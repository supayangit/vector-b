// Admin storage-cleanup queue (BullMQ).
//
// Two job types, deliberately mirroring queues/videoQueue.js conventions:
//   delete-video-storage  { videoId } — full purge of one video: local raw
//                                        file, HLS dir, posters dir, ALL cloud
//                                        objects under videos/<videoId>/, then
//                                        the PostgreSQL row (always LAST).
//   cleanup-failed-video  {}          — sweep of every failed video's local
//                                        raw/staging files (documents kept).
//
// Payloads carry a videoId ONLY — never filesystem paths. Every local path is
// derived server-side from the videoId and validated against the uploads
// root before deletion (see services/admin/video/videoCleanupService.js).
//
// jobId is DETERMINISTIC (`<action>-<videoId|bulk>`): re-requesting the same
// cleanup while a job is queued/active returns the SAME job (idempotent
// double-click / multi-admin protection). Terminal jobs are pruned on the
// next request so a re-run always works (see addCleanupJob). Ids are joined
// with '-' and colon-free by construction — BullMQ rejects ':' in custom
// job ids ("id cannot contain :") because Redis job keys are parsed by
// splitting on it.

import { Queue } from 'bullmq'
import { createRedis } from '../config/redis.js'
import { ENQUEUE_TIMEOUT_MS } from '../config/env.js'

export const VIDEO_CLEANUP_QUEUE_NAME = 'video-cleanup-queue'
export const CLEANUP_JOB_DELETE_VIDEO = 'delete-video-storage'
export const CLEANUP_JOB_CLEANUP_FAILED = 'cleanup-failed-video'

// Lazily created so importing this module never opens a Redis connection —
// same rationale as videoQueue.js (API gets a producer only when enqueueing;
// the cleanup worker never enqueues).
let queueInstance = null

const defaultJobOptions = {
	// Destructive work is idempotent by design, so automatic retries are safe:
	// a re-run simply re-lists and re-deletes (missing = success).
	attempts: 3,
	backoff: {
		type: 'exponential',
		delay: 5000,
	},
	removeOnComplete: {
		age: 24 * 60 * 60,
		count: 50,
	},
	removeOnFail: {
		age: 7 * 24 * 60 * 60,
		count: 100,
	},
}

export const getVideoCleanupQueue = () => {
	if (!queueInstance) {
		queueInstance = new Queue(VIDEO_CLEANUP_QUEUE_NAME, {
			connection: createRedis(),
			defaultJobOptions,
		})
	}
	return queueInstance
}

// BullMQ forbids ':' in custom job ids, so ids are joined with '-' and every
// dynamic part is stripped to the safe charset [A-Za-z0-9_-] before joining.
const JOB_ID_UNSAFE_RE = /[^A-Za-z0-9_-]/g

export const buildCleanupJobId = (action, videoId) => {
	const suffix = videoId ? String(videoId).replace(JOB_ID_UNSAFE_RE, '') : 'bulk'
	return `${action}-${suffix}`
}

const isTerminalJobState = (state) =>
	state === 'completed' || state === 'failed' || state === 'unknown'

/**
 * Enqueues one cleanup job (bounded by ENQUEUE_TIMEOUT_MS like addTranscodeJob,
 * so a Redis outage can never hang the admin request).
 *
 * Idempotency contract:
 * - If a job with the same deterministic id is waiting/active/delayed, BullMQ
 *   returns the EXISTING job — callers surface the same jobId to every admin.
 * - If the previous run is terminal (completed/failed), it is removed first
 *   so the request genuinely re-runs instead of returning a stale job.
 */
export async function addCleanupJob({ action, videoId, actor } = {}) {
	if (action !== CLEANUP_JOB_DELETE_VIDEO && action !== CLEANUP_JOB_CLEANUP_FAILED) {
		throw new Error(`Unknown cleanup action: ${action}`)
	}
	if (action === CLEANUP_JOB_DELETE_VIDEO && !videoId) {
		throw new Error('videoId is required for delete-video-storage')
	}

	const queue = getVideoCleanupQueue()
	const jobId = buildCleanupJobId(action, videoId)
	// Diagnostic: makes the exact id reaching BullMQ visible in server logs.
	// A healthy enqueue prints e.g. id="cleanup-failed-video-bulk" — if a ':'
	// ever appears here, that's the bug; if you never see this line, the
	// running process is not executing this file (stale server — restart it).
	console.log(`[videoCleanupQueue] buildCleanupJobId result: id="${jobId}" action="${action}" videoId="${videoId}" contains_colon=${jobId.includes(':')}`)
	console.log(`[videoCleanupQueue] enqueueing cleanup job id="${jobId}" (action=${action})`)

	// Re-run support: prune the terminal predecessor (best-effort — a race
	// with BullMQ's own retention pruning is harmless).
	try {
		const existing = await queue.getJob(jobId)
		if (existing && isTerminalJobState(await existing.getState())) {
			await existing.remove()
		}
	} catch {
		// Ignore lookup/remove failures: add() below still collapses onto any
		// live job, and a truly stale one will be pruned by retention.
	}

	console.log(`[videoCleanupQueue] About to call queue.add with: action="${action}" jobId="${jobId}"`)
	// Include optional actor info in the job data so workers can record who
	// requested the cleanup (useful for activity logs).
	const jobData = videoId ? { videoId: String(videoId) } : {}
	if (actor && (actor.id || actor.type)) jobData.actor = actor
	const addPromise = queue.add(
		action,
		jobData,
		{ jobId }
	)

	let timeoutId
	const timeoutPromise = new Promise((_, reject) => {
		timeoutId = setTimeout(() => {
			const error = new Error(
				`Timed out after ${ENQUEUE_TIMEOUT_MS}ms waiting for Redis to accept the cleanup job — ` +
					'is Redis reachable at the configured REDIS_URL?'
			)
			error.code = 'ENQUEUE_TIMEOUT'
			reject(error)
		}, ENQUEUE_TIMEOUT_MS)
	})

	try {
		const job = await Promise.race([addPromise, timeoutPromise])
		clearTimeout(timeoutId)
		return job
	} catch (error) {
		clearTimeout(timeoutId)
		if (error?.code === 'ENQUEUE_TIMEOUT') {
			addPromise
				.then((orphan) => {
					if (!orphan) return undefined
					console.warn(
						`[videoCleanupQueue] Late enqueue after timeout — removing orphan job ${orphan.id}`
					)
					return orphan.remove().catch(() => {})
				})
				.catch(() => {})
		}
		throw error
	}
}

/** Fetches one cleanup job (or null) — used for snapshots and SSE streams. */
export const getCleanupJob = (jobId) => getVideoCleanupQueue().getJob(jobId)

/** Closes the producer connection (no-op if this process never created one). */
export async function closeCleanupQueue() {
	if (queueInstance) {
		await queueInstance.close()
		queueInstance = null
	}
}

export default {
	getVideoCleanupQueue,
	addCleanupJob,
	getCleanupJob,
	buildCleanupJobId,
	closeCleanupQueue,
	VIDEO_CLEANUP_QUEUE_NAME,
	CLEANUP_JOB_DELETE_VIDEO,
	CLEANUP_JOB_CLEANUP_FAILED,
}
