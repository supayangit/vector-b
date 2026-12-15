// Real-time video processing event bridge.
//
// ONE shared BullMQ QueueEvents instance per API process (never per-request):
// BullMQ already publishes job lifecycle events over Redis pub/sub, and this
// module fans them out to in-process subscribers keyed by videoId.
//
// The jobId→videoId mapping is learned from addTranscodeJob() at enqueue
// time. If the API restarted and lost the in-memory map, it is resolved
// lazily (and cached) from the job's own data — so a reconnecting client
// still receives events for jobs enqueued by a previous API process.
//
// PostgreSQL remains the durable source of truth: SSE handlers also re-read the
// Video document on a short interval (see videoProcessingStream.js), so a
// client that connects after an event always catches up regardless of this
// bridge. This module is a latency optimization, not the record of state.

import { QueueEvents } from 'bullmq'
import { createRedis } from '../config/redis.js'
import { sanitizeSensitiveOutput } from '../utils/sanitizeSensitiveOutput.js'
import { getVideoQueue, VIDEO_QUEUE_NAME } from './videoQueue.js'

let queueEvents = null

// jobId -> videoId (learned at enqueue time; lost on API restart)
const jobIdToVideoId = new Map()
// jobId -> videoId (lazily resolved from job data; cached for the process)
const resolvedJobIds = new Map()
// videoId -> Set<listener> (one entry per open SSE connection)
const subscribers = new Map()

/** Normalizes both legacy numeric progress and structured {stage, percentage}. */
const normalizeProgress = (data) => {
	if (typeof data === 'number') {
		return { stage: 'processing', percentage: Math.max(0, Math.min(100, Math.round(data))) }
	}
	if (data && typeof data === 'object' && typeof data.percentage === 'number') {
		return {
			stage: data.stage || 'processing',
			percentage: Math.max(0, Math.min(100, Math.round(data.percentage))),
		}
	}
	return null
}

const publish = (videoId, event) => {
	if (!videoId) return
	const set = subscribers.get(String(videoId))
	if (!set) return
	for (const listener of set) {
		try {
			listener(event)
		} catch (err) {
			console.error('[videoEvents] subscriber threw:', err?.message || err)
		}
	}
}

const resolveVideoId = async (jobId) => {
	const known = jobIdToVideoId.get(jobId) ?? resolvedJobIds.get(jobId)
	if (known) return String(known)
	try {
		const job = await getVideoQueue().getJob(jobId)
		const videoId = job?.data?.videoId
		if (videoId) {
			resolvedJobIds.set(jobId, String(videoId))
			return String(videoId)
		}
	} catch (err) {
		console.error('[videoEvents] job lookup failed:', err?.message || err)
	}
	return null
}

export const getVideoEvents = () => {
	if (!queueEvents) {
		queueEvents = new QueueEvents(VIDEO_QUEUE_NAME, { connection: createRedis() })

		queueEvents.on('progress', async ({ jobId, data }) => {
			console.log(`[videoEvents] QueueEvent progress job=${jobId} data=${JSON.stringify(data)}`)
			const normalized = normalizeProgress(data)
			if (!normalized) return
			const videoId = await resolveVideoId(jobId)
			publish(videoId, { type: 'progress', jobId, ...normalized })
		})

		queueEvents.on('completed', async ({ jobId }) => {
			console.log(`[videoEvents] QueueEvent completed job=${jobId}`)
			const videoId = await resolveVideoId(jobId)
			publish(videoId, { type: 'job_completed', jobId })
		})

		queueEvents.on('failed', async ({ jobId }) => {
			console.log(`[videoEvents] QueueEvent failed job=${jobId}`)
			const videoId = await resolveVideoId(jobId)
			// Distinguish "attempt failed, BullMQ will retry" from a terminal
			// failure by comparing consumed attempts against the job's config.
			let willRetry = false
			try {
				const job = await getVideoQueue().getJob(jobId)
				const attemptsMade = job?.attemptsMade ?? 0
				const attemptsConfigured = job?.opts?.attempts ?? 1
				willRetry = attemptsMade < attemptsConfigured
			} catch {
				// Conservative default: report as retrying rather than alarming
				// the user with a permanent failure that isn't one.
				willRetry = true
			}
			publish(videoId, {
				type: willRetry ? 'retrying' : 'failed',
				jobId,
				message: willRetry
					? 'An attempt failed — the job will retry automatically.'
					: 'Processing failed after all retries.',
			})
		})

		queueEvents.on('error', (err) => {
			console.error('[videoEvents] QueueEvents error:', sanitizeSensitiveOutput(err?.message || err))
		})
	}
	return queueEvents
}

/** Called by the producer right after a successful enqueue. */
export const registerJobMapping = (jobId, videoId) => {
	if (jobId && videoId) jobIdToVideoId.set(String(jobId), String(videoId))
}

/**
 * Subscribes one listener (an SSE connection) to all events for a video.
 * Returns an unsubscribe function — MUST be called when the connection
 * closes, otherwise listeners (and the connections behind them) leak.
 */
export const subscribeVideo = (videoId, listener) => {
	getVideoEvents()
	const key = String(videoId)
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
export const closeVideoProcessingEvents = async () => {
	subscribers.clear()
	if (queueEvents) {
		await queueEvents.close()
		queueEvents = null
	}
}
