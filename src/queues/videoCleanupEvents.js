// Real-time cleanup event bridge — mirrors queues/videoProcessingEvents.js.
//
// ONE shared BullMQ QueueEvents instance per API process (never per-request):
// BullMQ publishes job lifecycle events over Redis pub/sub and this module
// fans them out to in-process subscribers keyed by CLEANUP JOB id (not
// videoId — the bulk sweep has no single video).
//
// The worker publishes structured progress via job.updateProgress({...}) and
// the worker also persists its final summary as the job returnvalue, so a
// snapshot can always be rebuilt from Redis (queue.getJob) even after an API
// restart — this bridge is a latency optimization, not the record of state.

import { QueueEvents } from 'bullmq'
import { createRedis } from '../config/redis.js'
import { sanitizeSensitiveOutput } from '../utils/sanitizeSensitiveOutput.js'
import { getVideoCleanupQueue, VIDEO_CLEANUP_QUEUE_NAME } from './videoCleanupQueue.js'

let queueEvents = null

// jobId -> Set<listener> (one entry per open SSE connection)
const subscribers = new Map()

/** Normalizes both legacy numeric progress and structured cleanup payloads. */
const normalizeProgress = (data) => {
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

const publish = (jobId, event) => {
	const set = subscribers.get(String(jobId))
	if (!set) return
	for (const listener of set) {
		try {
			listener(event)
		} catch (err) {
			console.error('[videoCleanupEvents] subscriber threw:', err?.message || err)
		}
	}
}

export const getVideoCleanupEvents = () => {
	if (!queueEvents) {
		queueEvents = new QueueEvents(VIDEO_CLEANUP_QUEUE_NAME, { connection: createRedis() })

		queueEvents.on('progress', ({ jobId, data }) => {
			const normalized = normalizeProgress(data)
			if (!normalized) return
			publish(jobId, { type: 'progress', jobId, ...normalized })
		})

		queueEvents.on('completed', ({ jobId }) => {
			publish(jobId, { type: 'job_completed', jobId })
		})

		queueEvents.on('failed', async ({ jobId }) => {
			// Distinguish "attempt failed, BullMQ will retry" from terminal failure
			// by comparing consumed attempts against the job's config — same
			// approach as the processing bridge.
			let willRetry = false
			try {
				const job = await getVideoCleanupQueue().getJob(jobId)
				const attemptsMade = job?.attemptsMade ?? 0
				const attemptsConfigured = job?.opts?.attempts ?? 1
				willRetry = attemptsMade < attemptsConfigured
			} catch {
				// Conservative default: report as retrying rather than alarming the
				// user with a permanent failure that isn't one.
				willRetry = true
			}
			publish(jobId, {
				type: willRetry ? 'retrying' : 'job_failed',
				jobId,
				message: willRetry
					? 'A cleanup attempt failed — the job will retry automatically.'
					: 'Cleanup failed after all retries.',
			})
		})

		queueEvents.on('error', (err) => {
			console.error('[videoCleanupEvents] QueueEvents error:', sanitizeSensitiveOutput(err?.message || err))
		})
	}
	return queueEvents
}

/**
 * Subscribes one listener (an SSE connection) to all events for a cleanup
 * job. Returns an unsubscribe function — MUST be called when the connection
 * closes, otherwise listeners (and the connections behind them) leak.
 */
export const subscribeCleanup = (jobId, listener) => {
	getVideoCleanupEvents()
	const key = String(jobId)
	let set = subscribers.get(key)
	if (!set) {
		set = new Set()
		subscribers.set(key, set)
	}
	set.add(listener)
	return () => {
		const current = subscribers.get(key)
		if (!current) return
		current.delete(listener)
		if (current.size === 0) subscribers.delete(key)
	}
}

/** Closes the shared QueueEvents connection (API graceful shutdown). */
export const closeVideoCleanupEvents = async () => {
	subscribers.clear()
	if (queueEvents) {
		await queueEvents.close()
		queueEvents = null
	}
}

export default {
	getVideoCleanupEvents,
	subscribeCleanup,
	closeVideoCleanupEvents,
}
