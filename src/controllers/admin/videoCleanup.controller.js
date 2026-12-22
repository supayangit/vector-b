// Admin storage-cleanup API handlers.
//
// All responses are 202 Accepted + { jobId } — deletion is asynchronous by
// design (progress flows through GET /cleanup/:jobId and the SSE stream at
// GET /cleanup/:jobId/events). Auth (verifyAdmin) and rate limiting
// (adminLimiter) are applied by the routers upstream of these handlers.

import { getVideoSummaryById, updateVideoFields } from '../../repositories/videoRepository.js'
import {
	addCleanupJob,
	getCleanupJob,
	getVideoCleanupQueue,
	buildCleanupJobId,
	CLEANUP_JOB_DELETE_VIDEO,
	CLEANUP_JOB_CLEANUP_FAILED,
} from '../../queues/videoCleanupQueue.js'
import {
	getCleanupSnapshot,
	streamCleanupProgress,
} from '../../services/admin/video/cleanupProgressStream.js'
import { hasLiveProcessingJob } from '../../services/admin/video/videoCleanupService.js'

const VIDEO_ID_RE = /^[0-9a-fA-F]{24}$/
// Cleanup job ids are "<action>-<videoId|bulk>" — colon-free by construction
// (BullMQ rejects ':' in custom job ids).
const JOB_ID_RE = /^[A-Za-z0-9_-]{1,150}$/
const isLiveState = (state) => state === 'waiting' || state === 'delayed' || state === 'active'

const enqueueErrorStatus = (error) => (error?.code === 'ENQUEUE_TIMEOUT' ? 503 : 500)

/**
 * POST /api/admin/videos/:id/delete  (and DELETE /:id)
 * Requests the FULL purge of one video: local raw + HLS + posters, every
 * cloud object under videos/<id>/, and — last — the database record.
 */
export const requestVideoDeletion = async (req, res) => {
	try {
		const { id } = req.params
		if (!VIDEO_ID_RE.test(String(id || ''))) {
			return res.status(400).json({ success: false, message: 'Invalid video id' })
		}

		const video = await getVideoSummaryById(id)
		if (!video) {
			return res.status(404).json({ success: false, message: 'Video not found' })
		}

		// Concurrency guard: a live transcode pipeline must never race a purge.
		if (video.status === 'processing' || await hasLiveProcessingJob(video)) {
			return res.status(409).json({
				success: false,
				message:
					'Video still has a live processing job — wait for processing to finish or fail, then delete.',
			})
		}

		const jobId = buildCleanupJobId(CLEANUP_JOB_DELETE_VIDEO, id)

		// Idempotent double-request: when the same purge job is still queued or
		// active (double click, second admin session), return the SAME jobId
		// instead of enqueueing a duplicate.
		if (video.deletionStatus === 'purge_requested') {
			try {
				const existing = await getCleanupJob(jobId)
				if (existing && isLiveState(await existing.getState())) {
					return res.status(202).json({
						success: true,
						data: { jobId: String(existing.id), videoId: String(id), alreadyRequested: true },
						message: 'Video deletion is already in progress.',
					})
				}
			} catch {
				// Snapshot lookup failed — fall through and enqueue (the deterministic
				// jobId still collapses duplicates at the queue level).
			}
		}

		// Persist intent BEFORE enqueueing: the row badges as "Deleting…" and a
		// crash between here and the enqueue is visible + retryable.
		await updateVideoFields(id, { deletionStatus: 'purge_requested' })

		const actor = (req.user?.id || req.session?.user?.id) ? { id: String(req.user?.id || req.session?.user?.id), type: 'admin' } : undefined
		const job = await addCleanupJob({ action: CLEANUP_JOB_DELETE_VIDEO, videoId: String(id), actor })
		return res.status(202).json({
			success: true,
			data: { jobId: String(job.id), videoId: String(id) },
			message: 'Video deletion started.',
		})
	} catch (error) {
		console.error('[videoCleanup.controller] requestVideoDeletion failed:', error?.message || error)
		return res
			.status(enqueueErrorStatus(error))
			.json({ success: false, message: error?.message || 'Failed to start video deletion' })
	}
}

/**
 * POST /api/admin/videos/cleanup-failed
 * Requests ONE bulk sweep of failed videos' local files (documents kept).
 * Only one sweep runs at a time — a queued/active sweep is reused.
 */
export const requestFailedFilesCleanup = async (req, res) => {
	try {
		const queue = getVideoCleanupQueue()
		console.log('[videoCleanup.controller] requestFailedFilesCleanup: Getting live jobs from queue...')
		const liveJobs = await queue.getJobs(['waiting', 'delayed', 'active'])
		console.log('[videoCleanup.controller] Got', liveJobs.length, 'live jobs:', liveJobs.map(j => ({ id: j.id, name: j.name })))
		const running = liveJobs.find((job) => job.name === CLEANUP_JOB_CLEANUP_FAILED)
		if (running) {
			console.log('[videoCleanup.controller] Found existing running job:', running.id)
			return res.status(202).json({
				success: true,
				data: { jobId: String(running.id), alreadyRunning: true },
				message: 'Failed-file cleanup is already running.',
			})
		}

		console.log('[videoCleanup.controller] No existing job found, enqueueing new one...')
		const actor = (req.user?.id || req.session?.user?.id) ? { id: String(req.user?.id || req.session?.user?.id), type: 'admin' } : undefined
		const job = await addCleanupJob({ action: CLEANUP_JOB_CLEANUP_FAILED, actor })
		console.log('[videoCleanup.controller] New job created:', job.id)
		return res.status(202).json({
			success: true,
			data: { jobId: String(job.id) },
			message: 'Failed-file cleanup started.',
		})
	} catch (error) {
		console.error(
			'[videoCleanup.controller] requestFailedFilesCleanup failed:',
			error?.message || error
		)
		console.error('[videoCleanup.controller] Full error:', error)
		return res
			.status(enqueueErrorStatus(error))
			.json({ success: false, message: error?.message || 'Failed to start cleanup' })
	}
}

/** GET /api/admin/videos/cleanup/:jobId — one JSON snapshot of a cleanup job. */
export const getCleanupStatus = async (req, res) => {
	const { jobId } = req.params
	if (!JOB_ID_RE.test(String(jobId || ''))) {
		return res.status(400).json({ success: false, message: 'Invalid cleanup job id' })
	}

	const snapshot = await getCleanupSnapshot(jobId)
	if (snapshot.state === 'unknown') {
		return res.status(404).json({
			success: false,
			message: 'Cleanup job not found — it may have completed and been pruned.',
		})
	}
	return res.status(200).json({ success: true, data: snapshot })
}

/** GET /api/admin/videos/cleanup/:jobId/events — SSE stream (same snapshot). */
export const streamCleanupEvents = async (req, res) => {
	await streamCleanupProgress(req, res, req.params.jobId)
}

export default {
	requestVideoDeletion,
	requestFailedFilesCleanup,
	getCleanupStatus,
	streamCleanupEvents,
}
