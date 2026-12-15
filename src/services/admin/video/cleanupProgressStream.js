// Server-Sent Events (SSE) stream for one admin storage-cleanup job —
// mirrors services/admin/video/videoProcessingStream.js conventions.
//
// Mounted as:
//   GET /api/admin/videos/cleanup/:jobId        (JSON snapshot)
//   GET /api/admin/videos/cleanup/:jobId/events (this stream)
//
// Wire protocol (all payloads are JSON):
//   event: state  data: <snapshot>   — on connect and whenever it changes
//   event: done   data: <snapshot>   — exactly once at a terminal state,
//                                      then the server closes the connection
//   `: heartbeat` comments every 15s keep reverse proxies from reaping
//     an idle connection.
//
// Redis (via queues/videoCleanupQueue.js) is the snapshot source of truth:
// the worker persists structured progress on the job and its summary as the
// returnvalue, so a client connecting at any point — including after an API
// restart, when the event bridge's in-process state is cold — still receives
// the true current state. The bridge and the fallback poll interval merely
// trigger fresh snapshot reads.

import { subscribeCleanup } from '../../../queues/videoCleanupEvents.js'
import { getCleanupJob } from '../../../queues/videoCleanupQueue.js'
import { isS3Configured } from '../../../config/s3Client.js'
import { sanitizeCleanupError } from './videoCleanupService.js'

const STATE_POLL_INTERVAL_MS = 3000 // fallback snapshot cadence per connection
const HEARTBEAT_INTERVAL_MS = 15_000
const TERMINAL_CLOSE_DELAY_MS = 1_500 // let the done event flush before teardown
const MAX_STREAM_DURATION_MS = 10 * 60 * 1000 // absolute lifetime cap per connection
const MAX_STREAMS = 50 // backstop against runaway connection accumulation
const MAX_CONSECUTIVE_READ_ERRORS = 5

// Active streams, so graceful shutdown can end them immediately.
const activeStreams = new Set()

const normalizeProgressObject = (data) => {
	if (typeof data === 'number') {
		return { stage: 'cleaning', progress: Math.max(0, Math.min(100, Math.round(data))) }
	}
	if (data && typeof data === 'object') {
		return {
			stage: data.stage || 'cleaning',
			progress: Math.max(0, Math.min(100, Math.round(data.progress ?? 0))),
			message: typeof data.message === 'string' ? data.message : '',
			current: typeof data.current === 'number' ? data.current : undefined,
			total: typeof data.total === 'number' ? data.total : undefined,
			videoId: data.videoId ? String(data.videoId) : undefined,
			error: typeof data.error === 'string' ? data.error : undefined,
		}
	}
	return null
}

/**
 * Builds a sanitized cleanup snapshot from the persisted BullMQ job.
 * Never includes filesystem paths — results are stage/status/count shaped.
 */
export const getCleanupSnapshot = async (jobId) => {
	try {
		const job = await getCleanupJob(jobId)
		if (!job) return { jobId: String(jobId), action: null, state: 'unknown' }

		const state = await job.getState() // waiting|active|completed|failed|unknown|…
		const progress = normalizeProgressObject(job.progress)
		const attemptsMade = job.attemptsMade ?? 0
		const attemptsConfigured = job.opts?.attempts ?? 1

		return {
			jobId: String(job.id),
			action: job.name,
			videoId: job.data?.videoId ? String(job.data.videoId) : null,
			state,
			stage:
				progress?.stage ||
				(state === 'completed' ? 'completed' : state === 'failed' ? 'failed' : 'queued'),
			message: progress?.message || '',
			progress: progress?.progress ?? (state === 'completed' ? 100 : 0),
			current: progress?.current,
			total: progress?.total,
			videoId: progress?.videoId || (job.data?.videoId ? String(job.data.videoId) : null),
			error:
				state === 'failed'
					? sanitizeCleanupError(job.failedReason)
					: sanitizeCleanupError(progress?.error || ''),
			result: state === 'completed' ? job.returnvalue ?? null : null,
			attemptsMade,
			willRetry: state === 'failed' ? attemptsMade < attemptsConfigured : false,
			cloudConfigured: isS3Configured(),
		}
	} catch (err) {
		console.error('[cleanupStream] snapshot failed:', err?.message || err)
		return { jobId: String(jobId), action: null, state: 'unknown' }
	}
}

export const isTerminalCleanupSnapshot = (snapshot) =>
	snapshot.state === 'completed' || snapshot.state === 'failed' || snapshot.state === 'unknown'

const writeEvent = (res, event, payload) => {
	if (res.writableEnded) return
	try {
		res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
		if (typeof res.flush === 'function') res.flush()
	} catch {
		// socket gone — teardown will handle it
	}
}

/**
 * Streams cleanup progress for one job. Bounded like the processing stream:
 * refused with 503 when too many connections are live, heartbeat + poll
 * fallback while open, terminal close after `done`.
 */
export const streamCleanupProgress = async (req, res, jobId) => {
	// Same charset as JOB_ID_RE in the controller: ids are "<action>-<suffix>",
	// colon-free by construction (BullMQ rejects ':' in custom job ids).
	if (!jobId || !/^[A-Za-z0-9_-]{1,150}$/.test(jobId)) {
		return res.status(400).json({ success: false, message: 'Invalid cleanup job id' })
	}

	if (activeStreams.size >= MAX_STREAMS) {
		// Refuse rather than queue — the client falls back to polling.
		return res.status(503).json({ success: false, message: 'Too many live cleanup streams' })
	}

	res.status(200).set({
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-cache, no-transform',
		Connection: 'keep-alive',
		'X-Accel-Buffering': 'no',
	})
	res.flushHeaders?.()

	activeStreams.add(res)

	let closed = false
	let lastPayload = ''
	let consecutiveReadErrors = 0
	let pollTimer
	let heartbeatTimer
	let maxLifetimeTimer

	const teardown = () => {
		if (closed) return
		closed = true
		clearInterval(pollTimer)
		clearInterval(heartbeatTimer)
		clearTimeout(maxLifetimeTimer)
		activeStreams.delete(res)
		try {
			res.end()
		} catch {
			// already gone
		}
	}

	const emitSnapshot = async () => {
		if (closed) return
		try {
			const snapshot = await getCleanupSnapshot(jobId)
			consecutiveReadErrors = 0
			const payload = JSON.stringify(snapshot)
			if (payload !== lastPayload) {
				lastPayload = payload
				writeEvent(res, 'state', snapshot)
			}
			if (isTerminalCleanupSnapshot(snapshot)) {
				writeEvent(res, 'done', snapshot)
				setTimeout(teardown, TERMINAL_CLOSE_DELAY_MS)
			}
		} catch {
			consecutiveReadErrors += 1
			if (consecutiveReadErrors >= MAX_CONSECUTIVE_READ_ERRORS) teardown()
		}
	}

	// Event-driven refresh (bridge) + poll fallback + heartbeat + lifetime cap.
	const unsubscribe = subscribeCleanup(jobId, () => {
		void emitSnapshot()
	})
	await emitSnapshot()
	if (closed) return // terminal on the very first snapshot; teardown scheduled

	pollTimer = setInterval(() => {
		void emitSnapshot()
	}, STATE_POLL_INTERVAL_MS)
	heartbeatTimer = setInterval(() => {
		if (!closed && !res.writableEnded) {
			try {
				res.write(': heartbeat\n\n')
			} catch {
				teardown()
			}
		}
	}, HEARTBEAT_INTERVAL_MS)
	maxLifetimeTimer = setTimeout(teardown, MAX_STREAM_DURATION_MS)

	req.on('close', teardown)
	res.on('error', teardown)
}

/** Ends every live cleanup stream (API graceful shutdown). */
export const closeAllCleanupStreams = () => {
	for (const res of activeStreams) {
		try {
			res.end()
		} catch {
			// already gone
		}
	}
	activeStreams.clear()
}

export default {
	getCleanupSnapshot,
	isTerminalCleanupSnapshot,
	streamCleanupProgress,
	closeAllCleanupStreams,
}


