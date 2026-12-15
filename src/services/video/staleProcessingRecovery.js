// Stuck-processing reconciliation sweep.
//
// Videos can get stranded in status "processing" with nothing actually
// working on them when:
//   - Redis loses its dataset (BullMQ jobs vanish, Video docs remain),
//   - the API crashes between the Video.save() and the queue add(),
//   - the worker dies after its final attempt but before the final
//     "failed" DB write lands.
// This sweep (started from server.js) runs on an interval, finds videos that
// have been "processing" longer than STALE_PROCESSING_THRESHOLD_MS, and
// either re-enqueues them (self-healing) or marks them failed with a
// diagnostic error — so nothing stays stuck silently.

import { listStaleProcessingVideos, getVideoById, updateVideoFields } from '../../repositories/videoRepository.js'
import { addTranscodeJob, getVideoQueue } from '../../queues/videoQueue.js'
import { registerJobMapping } from '../../queues/videoProcessingEvents.js'
import {
	STALE_PROCESSING_THRESHOLD_MS,
	STALE_PROCESSING_SWEEP_INTERVAL_MS,
} from '../../config/env.js'

const SWEEP_BATCH_LIMIT = 25

let sweepTimer = null
let sweeping = false

const markFailed = async (video, message) => {
	console.warn(`[staleRecovery] Video ${video._id} ("${video.title}") → failed: ${message}`)
	await updateVideoFields(video._id, { status: 'failed', processingError: message, processingStage: 'failed' })
}

/**
 * Re-enqueues a stale video from its recorded raw file path. Safe against
 * duplication: a job that is still active/waiting is never re-enqueued
 * (checked by the caller), and the video's status is re-read first in case
 * it changed while the sweep was running.
 */
const requeue = async (video) => {
	// Re-read: the state may have changed between the query and now.
	const fresh = await getVideoById(video._id)
	if (!fresh || fresh.status !== 'processing') return

	if (!fresh.rawFileUrl) {
		await markFailed(
			fresh,
			'Recovery failed: no raw file path recorded for this video — re-upload required'
		)
		return
	}

	console.warn(
		`[staleRecovery] Video ${fresh._id} ("${fresh.title}") has been "processing" too long with no live queue job — re-enqueuing`
	)
	const job = await addTranscodeJob({
		videoId: String(fresh._id),
		rawFilePath: fresh.rawFileUrl,
	})
	// Pre-seed the SSE bridge's jobId→videoId map for the replacement job.
	registerJobMapping(job?.id, String(fresh._id))
	await updateVideoFields(fresh._id, { status: 'processing', processingError: '', processingJobId: String(job?.id || '') })
}

const recoverVideo = async (video) => {
	const job = video.processingJobId
		? await getVideoQueue().getJob(video.processingJobId)
		: null

	if (job) {
		const state = await job.getState()
		// A live job (active/waiting/delayed) means processing is genuinely
		// still possible — long transcodes can legitimately exceed the sweep
		// threshold — so leave those alone.
		if (state === 'active' || state === 'waiting' || state === 'wait' || state === 'delayed') {
			return
		}
		if (state === 'completed') {
			await markFailed(
				video,
				'Recovery: queue job completed but the video was never finalized (possible DB write failure) — verify the files and re-run or re-upload'
			)
			return
		}
		if (state === 'failed') {
			await markFailed(
				video,
				`Recovery: queue job exhausted its retries — ${job.failedReason || 'unknown failure reason'}`
			)
			return
		}
	}

	// No job at all: lost Redis data, crash before enqueue, or a job that
	// was already removed by the retention policy.
	await requeue(video)
}

const sweepOnce = async () => {
	if (sweeping) return
	sweeping = true
	try {
		const cutoff = new Date(Date.now() - STALE_PROCESSING_THRESHOLD_MS)
		const stale = await listStaleProcessingVideos({ cutoff, limit: SWEEP_BATCH_LIMIT })

		for (const video of stale) {
			try {
				// eslint-disable-next-line no-await-in-loop
				await recoverVideo(video)
			} catch (error) {
				console.error(
					`[staleRecovery] Failed to recover video ${video._id}:`,
					error?.message || error
				)
			}
		}

		if (stale.length) {
			console.log(`[staleRecovery] Sweep examined ${stale.length} stale "processing" video(s)`)
		}
	} catch (error) {
		console.error('[staleRecovery] Sweep failed:', error?.message || error)
	} finally {
		sweeping = false
	}
}

export const startStaleProcessingRecovery = () => {
	if (sweepTimer) return
	console.log(
		`[staleRecovery] Started — sweeping every ${STALE_PROCESSING_SWEEP_INTERVAL_MS}ms for videos stuck in "processing" longer than ${STALE_PROCESSING_THRESHOLD_MS}ms`
	)
	// First sweep is delayed so a freshly booted service never races its own
	// startup; both timers are unref'd so they never keep the process alive.
	setTimeout(() => {
		sweepOnce()
	}, 30_000).unref?.()
	sweepTimer = setInterval(() => {
		sweepOnce()
	}, STALE_PROCESSING_SWEEP_INTERVAL_MS)
	sweepTimer.unref?.()
}

export const stopStaleProcessingRecovery = () => {
	if (sweepTimer) {
		clearInterval(sweepTimer)
		sweepTimer = null
	}
}

export default { startStaleProcessingRecovery, stopStaleProcessingRecovery }
