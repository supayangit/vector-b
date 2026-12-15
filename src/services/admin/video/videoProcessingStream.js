// Server-Sent Events (SSE) stream for one video's processing pipeline.
//
// Mounted as GET /api/admin/videos/:id/events (routes/admin/video.routes.js),
// behind the same verifyAdmin gate as every other admin video route.
//
// Wire protocol (all payloads are JSON):
//   event: state  data: { videoId, status, stage, percentage, cloudSyncEnabled, error }
//     — emitted on connect and whenever the snapshot changes.
//   event: done   data: <same shape>
//     — emitted exactly once when the pipeline reaches a terminal state;
//       the server closes the connection shortly afterwards.
//   `: heartbeat` comments every 15s keep reverse proxies from reaping
//     an idle connection.
//
// PostgreSQL is the source of truth: both the QueueEvents bridge and the
// fallback poll interval merely *trigger* a fresh Video read, so a client
// connecting at any point (including after an API restart, when the bridge's
// jobId→videoId map is cold) always receives the true current state.
//
// Terminal states: stage 'synced', stage 'failed' (or status 'failed'), or
// stage 'processed' when cloud sync is not configured (the pipeline
// deliberately stops there in that deployment — see cloudSyncService.js).

import { getVideoById } from '../../../repositories/videoRepository.js'
import { isValidId } from '../../../utils/id.js'
import { subscribeVideo } from '../../../queues/videoProcessingEvents.js'
import { isS3Configured } from '../../../config/s3Client.js'
import { CDN_BASE_URL } from '../../../config/env.js'

const STATE_POLL_INTERVAL_MS = 3000 // fallback re-read cadence per connection
const HEARTBEAT_INTERVAL_MS = 15_000
const TERMINAL_CLOSE_DELAY_MS = 1_500 // let the done event flush before teardown
const MAX_STREAM_DURATION_MS = 10 * 60 * 1000 // absolute lifetime cap per connection
const MAX_STREAMS = 50 // backstop against runaway connection accumulation
const MAX_CONSECUTIVE_READ_ERRORS = 5

// Active streams, so graceful shutdown can end them immediately instead of
// waiting for sockets/timeouts to notice.
const activeStreams = new Set()

const isCloudSyncConfigured = () => Boolean(isS3Configured() && CDN_BASE_URL)

const sanitizeProcessingError = (message) =>
	String(message || '')
		// FFmpeg/S3 error strings can embed absolute server filesystem paths —
		// never forward those to the client.
		.replace(/(?:[A-Za-z]:)?(?:[\\/][^\s'"\\/]+)+[\\/]?/g, '<path>')
		.slice(0, 200)

const buildSnapshot = (video) => ({
	videoId: String(video._id),
	status: video.status,
	stage: video.processingStage || 'queued',
	percentage: Math.max(0, Math.min(100, Math.round(video.processingProgress || 0))),
	cloudSyncEnabled: isCloudSyncConfigured(),
	error:
		video.status === 'failed' || video.processingStage === 'failed'
			? sanitizeProcessingError(video.processingError)
			: '',
})

const isTerminalState = (video) => {
	if (video.status === 'failed' || video.processingStage === 'failed') return true
	if (video.processingStage === 'synced') return true
	return video.processingStage === 'processed' && !isCloudSyncConfigured()
}

const writeEvent = (res, event, payload) => {
	if (res.writableEnded) return
	res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
}

export const streamVideoProcessing = async (req, res, videoId) => {
	if (!isValidId(videoId)) {
		return res.status(400).json({ success: false, message: 'Invalid video id' })
	}

	if (activeStreams.size >= MAX_STREAMS) {
		// Refuse rather than queue — the client's EventSource surfaces this and
		// the admin UI falls back to ordinary polling until slots free up.
		return res.status(503).json({ success: false, message: 'Too many live processing streams' })
	}

	const video = await getVideoById(videoId)
	if (!video) {
		return res.status(404).json({ success: false, message: 'Video not found' })
	}

	res.status(200).set({
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-cache, no-transform',
		Connection: 'keep-alive',
		// Disable nginx response buffering when deployed behind one.
		'X-Accel-Buffering': 'no',
	})
	res.flushHeaders?.()

	let closed = false
	let lastSnapshotJson = ''
	let unsubscribe = null
	let pollTimer = null
	let heartbeatTimer = null
	let closeTimer = null
	let maxAgeTimer = null
	let consecutiveReadErrors = 0

	const cleanup = () => {
		if (closed) return
		closed = true
		activeStreams.delete(res)
		if (unsubscribe) {
			try {
				unsubscribe()
			} catch {
				/* bridge already torn down */
			}
		}
		if (pollTimer) clearInterval(pollTimer)
		if (heartbeatTimer) clearInterval(heartbeatTimer)
		if (closeTimer) clearTimeout(closeTimer)
		if (maxAgeTimer) clearTimeout(maxAgeTimer)
	}

	const closeAfterTerminal = () => {
		if (closeTimer) return
		// Small grace period so the terminal event actually flushes to the
		// client before teardown.
		closeTimer = setTimeout(() => {
			cleanup()
			res.end()
		}, TERMINAL_CLOSE_DELAY_MS)
		closeTimer.unref?.()
	}

	const sendSnapshot = async () => {
		if (closed) return
		let video
		try {
			video = await getVideoById(videoId)
		} catch (err) {
			consecutiveReadErrors += 1
			console.error(`[videoStream] Failed to read video ${videoId}:`, err?.message || err)
			if (consecutiveReadErrors >= MAX_CONSECUTIVE_READ_ERRORS) {
				cleanup()
				res.end()
			}
			return
		}
		if (!video) {
			// Video deleted while a client was watching — end the stream.
			cleanup()
			res.end()
			return
		}

		consecutiveReadErrors = 0
		const snapshot = buildSnapshot(video)
		const json = JSON.stringify(snapshot)

		if (isTerminalState(video)) {
			if (json !== lastSnapshotJson) {
				writeEvent(res, 'state', snapshot)
				lastSnapshotJson = json
			}
			writeEvent(res, 'done', snapshot)
			closeAfterTerminal()
			return
		}

		if (json === lastSnapshotJson) return
		lastSnapshotJson = json
		writeEvent(res, 'state', snapshot)
	}

	activeStreams.add(res)

	// The bridge event only says "something happened" — the snapshot itself is
	// always re-read from PostgreSQL so it can never go stale.
	unsubscribe = subscribeVideo(videoId, () => {
		sendSnapshot()
	})

	pollTimer = setInterval(() => {
		sendSnapshot()
	}, STATE_POLL_INTERVAL_MS)
	pollTimer.unref?.()

	heartbeatTimer = setInterval(() => {
		if (!res.writableEnded) res.write(': heartbeat\n\n')
	}, HEARTBEAT_INTERVAL_MS)
	heartbeatTimer.unref?.()

	// Lifetime cap: the server simply drops the connection (no synthetic
	// terminal event) — an EventSource treats that as a network error and
	// reconnects automatically, receiving a fresh snapshot.
	maxAgeTimer = setTimeout(() => {
		cleanup()
		res.end()
	}, MAX_STREAM_DURATION_MS)
	maxAgeTimer.unref?.()

	req.on('close', () => cleanup()) // client disconnected
	res.on('error', () => cleanup())

	await sendSnapshot() // guaranteed initial state, synchronously flushed
}

/** Graceful shutdown: end every open stream so sockets do not dangle. */
export const closeAllVideoStreams = () => {
	for (const res of activeStreams) {
		try {
			res.end()
		} catch {
			/* socket already gone */
		}
	}
	activeStreams.clear()
}
