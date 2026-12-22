// Admin storage cleanup pipelines (worker-side).
//
// Consumed ONLY by workers/videoCleanupWorker.js. Progress is published via
// job.updateProgress({ stage, progress, message, current, total, videoId }) â€”
// structured objects, picked up by the API through
// queues/videoCleanupEvents.js and services/admin/video/cleanupProgressStream.js.
//
// SAFETY RULES:
// - Local paths are ALWAYS derived server-side from the validated videoId and
//   re-validated against the uploads roots before deletion (removePathSafe).
//   Client strings never become paths.
// - Cloud deletion is scoped to `videos/<videoId>/` only â€” never the bucket.
// - The PostgreSQL row is deleted LAST: a missing row on a re-run
//   therefore means "storage already cleaned" (crash-safe idempotency).
// - Missing local/cloud resources count as SUCCESS (already clean).
// - The database step is skipped entirely if any storage step failed, so a
//   failed purge never orphans storage while claiming success.
// - Failed-file cleanup keeps documents with status 'failed'; per-video
//   results are persisted (storageCleanup* fields) for auditing and the UI

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { listReferencedRawFileUrls, findExistingVideoIds, getVideoById, deleteVideoWithDependents, updateVideoFields, updateVideoStorageCleanup, listVideosForCleanup } from '../../../repositories/videoRepository.js'
import { withTransaction } from '../../../config/pg.js'
import { recordActivity } from '../activity.service.js'
import { removePathSafe } from '../../../utils/cleanup.js'
import { deleteVideoCloudStorage } from '../../video/storageService.js'
import { isS3Configured } from '../../../config/s3Client.js'
import { getVideoQueue } from '../../../queues/videoQueue.js'
import {
	CLEANUP_JOB_DELETE_VIDEO,
	CLEANUP_JOB_CLEANUP_FAILED,
} from '../../../queues/videoCleanupQueue.js'
import { RAW_UPLOAD_DIR } from '../../../middlewares/uploadMiddleware.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// Same staging roots the pipeline writes to (cloudSyncService.js layout):
// For HLS/Posters: src/services/admin/video -> ../../.. (4 ups) -> VECTOR-server -> uploads/<dir>
// For Raw: imported directly from uploadMiddleware.js which also computes it correctly
const HLS_ROOT_DIR = path.join(__dirname, '..', '..', '..', '..', 'uploads', 'hls')
const POSTERS_ROOT_DIR = path.join(__dirname, '..', '..', '..', '..', 'uploads', 'posters')

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/

// FFmpeg/S3 error strings can embed absolute server filesystem paths â€”
// never forward those to the client or persist them verbatim.
export const sanitizeCleanupError = (message) =>
	String(message || '')
		.replace(/(?:[A-Za-z]:)?(?:[\\/][^\s'"\\/]+)+[\\/]?/g, '<path>')
		.slice(0, 300)

/** Publishes progress; a failing Redis round-trip must never kill the job. */
const reportProgress = async (job, payload) => {
	try {
		await job.updateProgress(payload)
	} catch (err) {
		console.warn('[videoCleanupService] updateProgress failed:', err?.message || err)
	}
}

/**
 * Resolves the local raw-file path from the STORED URL. Never trusts the
 * URL as a path: only the basename survives, re-joined under the uploads/raw
 * root (which removes any traversal segments by construction). removePathSafe
 * re-validates containment as a second guard.
 */
export const resolveLocalRawPath = (rawFileUrl) => {
	if (!rawFileUrl || typeof rawFileUrl !== 'string') return null
	return path.join(RAW_UPLOAD_DIR, path.basename(rawFileUrl))
}

const countFilesRecursively = (dirPath) => {
	if (!fs.existsSync(dirPath)) return 0
	let count = 0
	for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
		if (entry.isDirectory()) count += countFilesRecursively(path.join(dirPath, entry.name))
		else count += 1
	}
	return count
}

const summarizeCounts = (steps) => ({
	rawFiles: steps.raw?.count || 0,
	hlsFiles: steps.hls?.count || 0,
	posterFiles: steps.posters?.count || 0,
	cloudObjects: steps.cloud?.count || 0,
})

/**
 * Scans upload directories and finds all valid video IDs (24-char hex strings).
 * Returns a Set of unique video IDs found in any upload directory.
 */
const findAllVideoIdsInUploads = async () => {
	const videoIds = new Set()
	const scanLog = []

	try {
		// Scan HLS directory
		scanLog.push(`[PurgeHLS] Path: ${HLS_ROOT_DIR}`)
		if (fs.existsSync(HLS_ROOT_DIR)) {
			const entries = fs.readdirSync(HLS_ROOT_DIR, { withFileTypes: true })
			scanLog.push(`[HLS] Found ${entries.length} entries`)
			for (const entry of entries) {
				scanLog.push(`[HLS] Entry: ${entry.name} (isDir: ${entry.isDirectory()}, matches: ${OBJECT_ID_RE.test(entry.name)})`)
				if (entry.isDirectory() && OBJECT_ID_RE.test(entry.name)) {
					videoIds.add(entry.name)
				}
			}
		} else {
			scanLog.push(`[HLS] Directory does not exist`)
		}

		// Scan Posters directory
		scanLog.push(`[Posters] Path: ${POSTERS_ROOT_DIR}`)
		if (fs.existsSync(POSTERS_ROOT_DIR)) {
			const entries = fs.readdirSync(POSTERS_ROOT_DIR, { withFileTypes: true })
			scanLog.push(`[Posters] Found ${entries.length} entries`)
			for (const entry of entries) {
				scanLog.push(`[Posters] Entry: ${entry.name} (isDir: ${entry.isDirectory()}, matches: ${OBJECT_ID_RE.test(entry.name)})`)
				if (entry.isDirectory() && OBJECT_ID_RE.test(entry.name)) {
					videoIds.add(entry.name)
				}
			}
		} else {
			scanLog.push(`[Posters] Directory does not exist`)
		}

		// For raw files: we need to check which files are referenced by videos in the database
		scanLog.push(`[Raw] Path: ${RAW_UPLOAD_DIR}`)
		if (fs.existsSync(RAW_UPLOAD_DIR)) {
			const entries = fs.readdirSync(RAW_UPLOAD_DIR, { withFileTypes: true })
			scanLog.push(`[Raw] Found ${entries.length} entries`)
			
			// Get all referenced raw files from the database
			const referencedFiles = await listReferencedRawFileUrls()
			const referencedBasenames = new Set(
				referencedFiles.map(v => path.basename(v.rawFileUrl)).filter(Boolean)
			)
			scanLog.push(`[Raw] Database references ${referencedBasenames.size} raw files`)

			// Find unreferenced files (orphans)
			for (const entry of entries) {
				if (entry.isFile()) {
					const isReferenced = referencedBasenames.has(entry.name)
					scanLog.push(`[Raw] Entry: ${entry.name} (referenced: ${isReferenced})`)
					
					// If not referenced, treat as orphan by creating a fake video ID based on filename
					// This allows us to track and delete it in the same mechanism
					if (!isReferenced) {
						const fakeId = `orphan-${entry.name}` 
						videoIds.add(fakeId)
						scanLog.push(`[Raw] Marked as orphan with ID: ${fakeId}`)
					}
				}
			}
		} else {
			scanLog.push(`[Raw] Directory does not exist`)
		}

		console.log('[videoCleanupService] Upload dir scan log:\n' + scanLog.join('\n'))
		console.log(`[videoCleanupService] Found ${videoIds.size} unique video IDs/orphans in uploads: ${Array.from(videoIds).join(', ')}`)
	} catch (error) {
		console.error('[videoCleanupService] Scan error:', error?.message || error)
		console.error('[videoCleanupService] Partial scan log:\n' + scanLog.join('\n'))
	}

	return videoIds
}

/**
 * Finds video IDs in upload directories that do NOT have corresponding
 * documents in the database. These are orphaned files safe to delete.
 */
const findOrphanedVideoIds = async (allUploadVideoIds) => {
	if (allUploadVideoIds.size === 0) return []

	const allIds = Array.from(allUploadVideoIds)
	const realVideoIds = allIds.filter(id => !id.startsWith('orphan-'))
	const orphanFileIds = allIds.filter(id => id.startsWith('orphan-'))

	// Query: which of the real video IDs exist in the database?
	let existingIdSet = new Set()
	if (realVideoIds.length > 0) {
		const existingIds = await findExistingVideoIds(realVideoIds)
		existingIdSet = new Set(existingIds.map((v) => String(v._id)))
	}

	// Orphans: real IDs in uploads but not in database, PLUS files marked as orphan-*
	const orphans = realVideoIds.filter((id) => !existingIdSet.has(id)).concat(orphanFileIds)
	console.log(`[videoCleanupService] Orphan breakdown: ${orphans.length} total (${realVideoIds.filter(id => !existingIdSet.has(id)).length} dir orphans + ${orphanFileIds.length} file orphans)`)
	return orphans
}

/**
 * For debugging â€” lists all directories in an upload folder (if it exists).
 */
const debugListUploadDir = (dirPath, label) => {
	if (!fs.existsSync(dirPath)) {
		console.log(`[DEBUG] ${label} path does not exist: ${dirPath}`)
		return
	}
	try {
		const entries = fs.readdirSync(dirPath, { withFileTypes: true })
		console.log(`[DEBUG] ${label} (${dirPath}): ${entries.length} entries`)
		entries.slice(0, 10).forEach(e => {
			const type = e.isDirectory() ? 'DIR' : e.isFile() ? 'FILE' : 'OTHER'
			const size = e.isFile() ? ` (${fs.statSync(path.join(dirPath, e.name)).size} bytes)` : ''
			console.log(`  [DEBUG] ${type}: ${e.name}${size}`)
		})
		if (entries.length > 10) console.log(`  [DEBUG] ... and ${entries.length - 10} more`)
	} catch (error) {
		console.error(`[DEBUG] Error listing ${label}:`, error?.message)
	}
}

/**
 * Cleans all orphaned files for a given video ID (files that exist in
 * uploads/ but have no corresponding video document).
 * 
 * Also handles special "orphan-filename" format for unreferenced raw files.
 */
const cleanOrphanedFiles = async (videoId, job, progress) => {
	console.log(`[cleanOrphanedFiles] Starting cleanup for orphan ${videoId}`)
	const { base, slice } = progress
	const counts = { rawFiles: 0, hlsFiles: 0, posterFiles: 0, cloudObjects: 0 }
	const failures = []

	// Special handling for "orphan-filename" format (unreferenced raw files)
	if (videoId.startsWith('orphan-')) {
		const filename = videoId.substring('orphan-'.length)
		const filePath = path.join(RAW_UPLOAD_DIR, filename)
		console.log(`[cleanOrphanedFiles] Handling orphan raw file: ${filename}, path: ${filePath}`)
		if (fs.existsSync(filePath)) {
			try {
				console.log(`[cleanOrphanedFiles] Attempting to remove orphan raw file: ${filename}`)
				const result = await removePathSafe(filePath, { rootDir: RAW_UPLOAD_DIR })
				console.log(`[cleanOrphanedFiles] Orphan raw file removal result:`, result)
				if (result.status === 'deleted') {
					counts.rawFiles = 1
				}
			} catch (error) {
				console.error(`[cleanOrphanedFiles] Orphan raw file cleanup failed:`, error?.message)
				failures.push(`raw file cleanup: ${sanitizeCleanupError(error?.message)}`)
			}
		} else {
			console.log(`[cleanOrphanedFiles] Orphan raw file already gone: ${filename}`)
		}
		console.log(`[cleanOrphanedFiles] Cleanup complete for orphan file ${videoId}:`, { counts, failures })
		return { counts, failures }
	}

	// Regular video ID handling (HLS, Posters, Cloud)
	// Clean HLS directory
	const hlsDir = path.join(HLS_ROOT_DIR, videoId)
	console.log(`[cleanOrphanedFiles] HLS dir: ${hlsDir}, exists: ${fs.existsSync(hlsDir)}`)
	if (fs.existsSync(hlsDir)) {
		try {
			const before = countFilesRecursively(hlsDir)
			console.log(`[cleanOrphanedFiles] HLS has ${before} files, attempting removal...`)
			const result = await removePathSafe(hlsDir, { rootDir: HLS_ROOT_DIR })
			console.log(`[cleanOrphanedFiles] HLS removal result:`, result)
			if (result.status === 'deleted') {
				counts.hlsFiles = before
			}
		} catch (error) {
			console.error(`[cleanOrphanedFiles] HLS cleanup failed:`, error?.message)
			failures.push(`hls cleanup: ${sanitizeCleanupError(error?.message)}`)
		}
	}

	// Clean Posters directory
	const postersDir = path.join(POSTERS_ROOT_DIR, videoId)
	console.log(`[cleanOrphanedFiles] Posters dir: ${postersDir}, exists: ${fs.existsSync(postersDir)}`)
	if (fs.existsSync(postersDir)) {
		try {
			const before = countFilesRecursively(postersDir)
			console.log(`[cleanOrphanedFiles] Posters has ${before} files, attempting removal...`)
			const result = await removePathSafe(postersDir, { rootDir: POSTERS_ROOT_DIR })
			console.log(`[cleanOrphanedFiles] Posters removal result:`, result)
			if (result.status === 'deleted') {
				counts.posterFiles = before
			}
		} catch (error) {
			console.error(`[cleanOrphanedFiles] Posters cleanup failed:`, error?.message)
			failures.push(`posters cleanup: ${sanitizeCleanupError(error?.message)}`)
		}
	}

	// Clean any raw files for this video ID (if they exist and are referenced)
	console.log(`[cleanOrphanedFiles] Raw dir: ${RAW_UPLOAD_DIR}, exists: ${fs.existsSync(RAW_UPLOAD_DIR)}`)
	if (fs.existsSync(RAW_UPLOAD_DIR)) {
		try {
			const entries = fs.readdirSync(RAW_UPLOAD_DIR, { withFileTypes: true })
			console.log(`[cleanOrphanedFiles] Raw dir has ${entries.length} entries`)
			for (const entry of entries) {
				if (entry.isFile() && entry.name.includes(videoId)) {
					const filePath = path.join(RAW_UPLOAD_DIR, entry.name)
					console.log(`[cleanOrphanedFiles] Found raw file: ${entry.name}, removing...`)
					const result = await removePathSafe(filePath, { rootDir: RAW_UPLOAD_DIR })
					console.log(`[cleanOrphanedFiles] Raw file removal result:`, result)
					if (result.status === 'deleted') {
						counts.rawFiles += 1
					}
				}
			}
		} catch (error) {
			console.error(`[cleanOrphanedFiles] Raw file cleanup failed:`, error?.message)
			failures.push(`raw file cleanup: ${sanitizeCleanupError(error?.message)}`)
		}
	}

	console.log(`[cleanOrphanedFiles] Cleanup complete for ${videoId}:`, { counts, failures })
	return { counts, failures }
}

/**
 * True when the video's processing pipeline still has a LIVE BullMQ job
 * (waiting/delayed/active). Such videos are still retryable â€” their raw file
 * must NEVER be cleaned, even though status is 'failed' (a retry attempt
 * needs the source file). Jobs with exhausted attempts sit in state 'failed'
 * (or are gone after retention) and are NOT live.
 */
export const hasLiveProcessingJob = async (video) => {
	const jobId = video?.processingJobId
	if (!jobId) return false
	try {
		const job = await getVideoQueue().getJob(String(jobId))
		if (!job) return false
		const state = await job.getState()
		return state === 'waiting' || state === 'delayed' || state === 'active'
	} catch {
		// If BullMQ is unreachable, be conservative: treat as live so a
		// retryable video's source file is never destroyed by mistake.
		return true
	}
}

/**
 * delete-video-storage â€” full purge of ONE video.
 * Stages: inspecting â†’ local_raw â†’ local_hls â†’ local_posters â†’ cloud â†’
 * database â†’ completed. Any storage-step failure skips the database step,
 * marks the document purge_failed, and throws so BullMQ retries the
 * (idempotent) pipeline.
 */
export const runDeleteVideoStorage = async (job) => {
	const videoId = String(job?.data?.videoId || '')
	if (!OBJECT_ID_RE.test(videoId)) {
		throw new Error('Invalid videoId in cleanup job payload')
	}

	await reportProgress(job, {
		stage: 'inspecting',
		progress: 2,
		message: 'Inspecting video recordâ€¦',
		videoId,
	})

	const video = await getVideoById(videoId)
	if (!video) {
		// The document is deleted LAST, so "no document" on a re-run means a
		// previous attempt already finished the purge. Report success â€” never
		// re-delete anything or fail the retried job.
		await reportProgress(job, {
			stage: 'completed',
			progress: 100,
			message: 'Video already deleted',
			videoId,
		})
		return {
			action: CLEANUP_JOB_DELETE_VIDEO,
			videoId,
			steps: { database: { status: 'already_deleted' } },
			counts: { rawFiles: 0, hlsFiles: 0, posterFiles: 0, cloudObjects: 0 },
			failures: [],
		}
	}

	if (video.status === 'processing' || await hasLiveProcessingJob(video)) {
		// Concurrency guard (worker-side re-check of the API guard): a purge
		// was requested while the pipeline is live. Fail so BullMQ retries;
		// the message tells the admin exactly what to do.
		throw new Error(
			'Video still has a live processing job; deletion was blocked to protect the pipeline. Wait for processing to finish or fail, then retry.'
		)
	}

	const rawPath = resolveLocalRawPath(video.rawFileUrl)
	const hlsDir = path.join(HLS_ROOT_DIR, videoId)
	const postersDir = path.join(POSTERS_ROOT_DIR, videoId)

	const steps = {
		raw: { status: 'pending' },
		hls: { status: 'pending' },
		posters: { status: 'pending' },
		cloud: { status: 'pending' },
		database: { status: 'not_attempted' },
	}
	const failures = []
	const runStep = async (name, fn) => {
		try {
			return await fn()
		} catch (error) {
			const message = sanitizeCleanupError(error?.message || String(error))
			failures.push(`${name}: ${message}`)
			return { status: 'failed', error: message }
		}
	}

	// Stages 1-3: local resources (independent of each other â€” one failure
	// must not stop the others).
	steps.raw = rawPath
		? await runStep('raw file', async () => {
				const result = await removePathSafe(rawPath, { rootDir: RAW_UPLOAD_DIR })
				return {
					status: result.status,
					count: result.status === 'deleted' ? 1 : 0,
					bytes: result.bytes || 0,
				}
			})
		: { status: 'missing', count: 0 }
	await reportProgress(job, {
		stage: 'local_raw',
		progress: 8,
		message: `Raw file: ${steps.raw.status}`,
		videoId,
	})

	steps.hls = await runStep('hls files', async () => {
		const before = countFilesRecursively(hlsDir)
		const result = await removePathSafe(hlsDir, { rootDir: HLS_ROOT_DIR })
		return { status: result.status, count: result.status === 'deleted' ? before : 0 }
	})
	await reportProgress(job, {
		stage: 'local_hls',
		progress: 16,
		message: `HLS files: ${steps.hls.status} (${steps.hls.count || 0} files)`,
		videoId,
	})

	steps.posters = await runStep('poster files', async () => {
		const before = countFilesRecursively(postersDir)
		const result = await removePathSafe(postersDir, { rootDir: POSTERS_ROOT_DIR })
		return { status: result.status, count: result.status === 'deleted' ? before : 0 }
	})
	await reportProgress(job, {
		stage: 'local_posters',
		progress: 24,
		message: `Poster files: ${steps.posters.status} (${steps.posters.count || 0} files)`,
		videoId,
	})

	// Stage 4: cloud objects under videos/<videoId>/ (paginated list + batched
	// delete with object-level progress 30â†’85). Skipped (NOT failed) when this
	// deployment has no cloud config â€” dev behaves identically to prod except
	// for that all-or-nothing configuration.
	if (isS3Configured()) {
		steps.cloud = await runStep('cloud objects', async () => {
			const result = await deleteVideoCloudStorage(videoId, {
				onProgress: ({ current, total, message }) =>
					reportProgress(job, {
						stage: 'cloud',
						progress: 30 + Math.round((current / Math.max(total, 1)) * 55),
						current,
						total,
						message,
						videoId,
					}),
			})
			return {
				status:
					result.status === 'deleted'
						? 'deleted'
						: result.status === 'partial'
							? 'failed'
							: 'nothing_to_delete',
				count: result.deleted,
				found: result.found,
				...(result.failed.length
					? { error: `${result.failed.length} cloud object(s) could not be deleted` }
					: {}),
			}
		})
	} else {
		steps.cloud = { status: 'skipped', reason: 'cloud_not_configured', count: 0 }
	}
	await reportProgress(job, {
		stage: 'cloud',
		progress: 86,
		message:
			steps.cloud.status === 'skipped'
				? 'Cloud storage: skipped (not configured)'
				: `Cloud objects: ${steps.cloud.status} (${steps.cloud.count || 0} deleted)`,
		videoId,
	})

	// Stage 5: the database record â€” ONLY when every storage step succeeded.
	if (failures.length === 0) {
		await reportProgress(job, {
			stage: 'database',
			progress: 92,
			message: 'Deleting database recordâ€¦',
			videoId,
		})
		steps.database = await runStep('database record', async () => {
			await withTransaction((client) => deleteVideoWithDependents(videoId, client))
			return { status: 'deleted' }
		})
		if (steps.database.status === 'failed') {
			await markPurgeFailed(videoId, steps, failures)
		}
	} else {
		// Safe ordering: never delete the doc while storage may remain.
		steps.database = { status: 'not_attempted', reason: 'storage_cleanup_failed' }
		await markPurgeFailed(videoId, steps, failures)
	}

	const summary = {
		action: CLEANUP_JOB_DELETE_VIDEO,
		videoId,
		title: video.title || '',
		steps,
		counts: summarizeCounts(steps),
		failures,
	}

	if (failures.length > 0 || steps.database.status !== 'deleted') {
		const reason = sanitizeCleanupError(
			failures.join('; ') || `database step ended as "${steps.database.status}"`
		)
		await reportProgress(job, { stage: 'failed', progress: 100, error: reason, videoId })
		throw new Error(`Video storage cleanup failed: ${reason}`)
	}

	await reportProgress(job, {
		stage: 'completed',
		progress: 100,
		message: 'Video and all storage deleted',
		videoId,
	})

	// Record activity: video deleted (by admin who requested the purge),
	// and record storage cleanup if files/objects were actually removed.
	try {
		const actor = job?.data?.actor
		const counts = summarizeCounts(steps)
		const removedSomething = Object.values(counts).some((n) => n > 0)
		if (actor && actor.id) {
			// Video deletion activity (document removed)
			await recordActivity({
				actorId: actor.id,
				actorType: actor.type === 'admin' ? 'admin' : 'user',
				action: 'video_deleted',
				entityType: 'video',
				entityId: videoId,
				metadata: { title: video.title },
			})
			// Record storage-cleaned only when something was actually removed
			if (removedSomething) {
				await recordActivity({
					actorId: actor.id,
					actorType: actor.type === 'admin' ? 'admin' : 'user',
					action: 'storage_cleaned',
					entityType: 'video',
					entityId: videoId,
					metadata: counts,
				})
			}
		}
	} catch (err) {
		console.error('[videoCleanupService] failed to record cleanup activities:', err?.message || err)
	}
	return summary

}

/** Persists purge-failure state so the admin UI shows what remains. */
const markPurgeFailed = async (videoId, steps, failures) => {
	try {
		await withTransaction(async (client) => {
			await updateVideoFields(videoId, { deletionStatus: 'purge_failed' }, client)
			await updateVideoStorageCleanup(videoId, { status: 'partial', error: sanitizeCleanupError(failures.join('; ')), at: new Date(), summary: summarizeCounts(steps) }, client)
		})
	} catch (err) {
		console.error('[videoCleanupService] markPurgeFailed failed:', err?.message || err)
	}
}

/**
 * cleanup-failed-video â€” sweeps failed videos' local raw/staging files.
 *
 * Eligibility rule (deliberately stricter than `status === 'failed'`):
 *   A failed video is eligible ONLY when its processing pipeline has NO live
 *   BullMQ job (waiting/delayed/active). A live job means BullMQ still plans
 *   a retry attempt that needs the source file â€” those videos are counted as
 *   `skippedRetryable` and left untouched. (staleProcessingRecovery only ever
 *   re-enqueues videos with status 'processing', so it can never conflict.)
 *
 * Per-video partial failures are PERSISTED (storageCleanupStatus 'partial')
 * and reported in the job's returnvalue summary â€” the sweep itself does not
 * throw for them, so one bad video cannot hide the results of the rest or
 * trigger a full re-run. Hard errors (DB/queue failures) propagate and fail
 * the job for BullMQ retry as usual.
 */
export const runCleanupFailedVideos = async (job) => {
	console.log('[videoCleanupService] ========== CLEANUP START ==========')
	console.log('[videoCleanupService] HLS_ROOT_DIR:', HLS_ROOT_DIR)
	console.log('[videoCleanupService] POSTERS_ROOT_DIR:', POSTERS_ROOT_DIR)
	console.log('[videoCleanupService] RAW_UPLOAD_DIR:', RAW_UPLOAD_DIR)
	
	debugListUploadDir(HLS_ROOT_DIR, 'HLS')
	debugListUploadDir(POSTERS_ROOT_DIR, 'POSTERS')
	debugListUploadDir(RAW_UPLOAD_DIR, 'RAW')
	
	await reportProgress(job, { stage: 'finding', progress: 1, message: 'Finding failed videosâ€¦' })

	console.log('[videoCleanupService] runCleanupFailedVideos START - querying for status=failed')
	const failedVideos = await listVideosForCleanup({ status: 'failed' })
	const checked = failedVideos.length
	console.log(`[videoCleanupService] Found ${checked} failed videos in database`, failedVideos.map(v => ({ id: v._id, title: v.title, rawFileUrl: v.rawFileUrl })))

	const eligible = []
	let skippedRetryable = 0
	for (const video of failedVideos) {
		if (await hasLiveProcessingJob(video)) skippedRetryable += 1
		else eligible.push(video)
	}

	const cloudConfigured = isS3Configured()
	const totals = { rawFiles: 0, hlsFiles: 0, posterFiles: 0, cloudObjects: 0 }
	const failures = []
	let cleaned = 0
	let nothingToRemove = 0

	await reportProgress(job, {
		stage: 'cleaning',
		progress: 5,
		current: 0,
		total: eligible.length,
		message: eligible.length
			? `Cleaning storage for failed videos (0 of ${eligible.length})â€¦`
			: 'No failed video files need cleaning',
	})

	for (let i = 0; i < eligible.length; i++) {
		const video = eligible[i]
		const videoId = String(video._id)
		const title = video.title || 'Untitled'
		const slice = 85 / Math.max(eligible.length, 1)
		const base = 5 + i * slice

		await reportProgress(job, {
			stage: 'cleaning',
			progress: Math.round(base),
			current: i,
			total: eligible.length,
			message: `Cleaning storage for "${title}" (${i + 1} of ${eligible.length})`,
			videoId,
		})

		const videoFailures = []
		const step = async (name, fn) => {
			try {
				return await fn()
			} catch (error) {
				const message = sanitizeCleanupError(error?.message || String(error))
				videoFailures.push(`${name}: ${message}`)
				return { status: 'failed', error: message }
			}
		}

		const raw = await step('raw file', async () => {
			const rawPath = resolveLocalRawPath(video.rawFileUrl)
			if (!rawPath) return { status: 'missing', count: 0 }
			const result = await removePathSafe(rawPath, { rootDir: RAW_UPLOAD_DIR })
			return { status: result.status, count: result.status === 'deleted' ? 1 : 0 }
		})

		const hls = await step('hls files', async () => {
			const hlsDir = path.join(HLS_ROOT_DIR, videoId)
			const before = countFilesRecursively(hlsDir)
			const result = await removePathSafe(hlsDir, { rootDir: HLS_ROOT_DIR })
			return { status: result.status, count: result.status === 'deleted' ? before : 0 }
		})

		const posters = await step('poster files', async () => {
			const postersDir = path.join(POSTERS_ROOT_DIR, videoId)
			const before = countFilesRecursively(postersDir)
			const result = await removePathSafe(postersDir, { rootDir: POSTERS_ROOT_DIR })
			return { status: result.status, count: result.status === 'deleted' ? before : 0 }
		})

		// Cloud objects are deleted only when they are confirmed to belong to
		// THIS failed video â€” the validated `videos/<videoId>/` prefix is
		// exactly that guarantee. Usually nothing is there (sync never ran).
		const cloud = cloudConfigured
			? await step('cloud objects', async () => {
					const result = await deleteVideoCloudStorage(videoId, {
						onProgress: ({ current, total, message }) =>
							reportProgress(job, {
								stage: 'cleaning',
								progress: Math.round(
									base + slice * (0.7 + 0.3 * (current / Math.max(total, 1)))
								),
								current,
								total,
								message: `Cleaning "${title}" â€” ${message}`,
								videoId,
							}),
					})
					return {
						status:
							result.status === 'deleted'
								? 'deleted'
								: result.status === 'partial'
									? 'failed'
									: 'nothing_to_delete',
						count: result.deleted,
					}
				})
			: { status: 'skipped', reason: 'cloud_not_configured', count: 0 }

		const counts = {
			rawFiles: raw.count || 0,
			hlsFiles: hls.count || 0,
			posterFiles: posters.count || 0,
			cloudObjects: cloud.count || 0,
		}
		totals.rawFiles += counts.rawFiles
		totals.hlsFiles += counts.hlsFiles
		totals.posterFiles += counts.posterFiles
		totals.cloudObjects += counts.cloudObjects

		const ok = videoFailures.length === 0
		const removedSomething = Object.values(counts).some((n) => n > 0)
		if (ok && removedSomething) cleaned += 1
		if (ok && !removedSomething) nothingToRemove += 1
		if (!ok) {
			failures.push({ videoId, title, error: videoFailures.join('; ') })
		}

		// The document is KEPT with status 'failed' â€” these fields are the
		// audit trail and the idempotency marker for any future re-run.
		try {
			await updateVideoStorageCleanup(videoId, { status: ok ? 'cleaned' : 'partial', at: new Date(), error: ok ? '' : videoFailures.join('; ').slice(0, 300), summary: counts })

			// If this sweep removed files for this video, record activity when
			// possible (actor passed through job payload during enqueue).
			try {
				const actor = job?.data?.actor
				if (ok && removedSomething && actor && actor.id) {
					await recordActivity({
						actorId: actor.id,
						actorType: actor.type === 'admin' ? 'admin' : 'user',
						action: 'storage_cleaned',
						entityType: 'video',
						entityId: videoId,
						metadata: counts,
					})
				}
			} catch (err) {
				console.error('[videoCleanupService] failed to record sweep activity:', err?.message || err)
			}
		} catch (err) {
			failures.push({
				videoId,
				title,
				error: `persisting cleanup status: ${sanitizeCleanupError(err?.message)}`,
			})
		}

		await reportProgress(job, {
			stage: 'cleaning',
			progress: Math.round(base + slice),
			current: i + 1,
			total: eligible.length,
			message: `Cleaning storage for "${title}" (${i + 1} of ${eligible.length})`,
			videoId,
		})

	}

	// Orphan cleanup pass: scan uploads directories for files/directories
	// with video IDs that don't have corresponding database entries.
	// These are safe to delete (unfinished uploads, crashed pipelines, etc).
	await reportProgress(job, {
		stage: 'finding_orphans',
		progress: 87,
		message: 'Scanning for orphaned filesâ€¦',
	})

	let orphansCleaned = 0
	let orphanFailures = []
	try {
		console.log('[videoCleanupService] Starting orphan scan...')
		const allUploadVideoIds = await findAllVideoIdsInUploads()
		console.log(`[videoCleanupService] Total video IDs found in uploads: ${allUploadVideoIds.size}`)
		
		const orphanedIds = await findOrphanedVideoIds(allUploadVideoIds)
		console.log(`[videoCleanupService] Orphaned IDs (no DB entry): ${orphanedIds.length}`, orphanedIds)

		if (orphanedIds.length > 0) {
			console.log(`[videoCleanupService] Starting cleanup of ${orphanedIds.length} orphaned videos`)
			await reportProgress(job, {
				stage: 'cleaning_orphans',
				progress: 88,
				message: `Found ${orphanedIds.length} orphaned video file(s) â€” cleaningâ€¦`,
				total: orphanedIds.length,
			})

			for (let i = 0; i < orphanedIds.length; i++) {
				const orphanId = orphanedIds[i]
				console.log(`[videoCleanupService] Cleaning orphan ${i + 1}/${orphanedIds.length}: ${orphanId}`)
				const slice = 5 / Math.max(orphanedIds.length, 1)
				const { counts, failures: orphanCleanFailures } = await cleanOrphanedFiles(
					orphanId,
					job,
					{ base: 88, slice }
				)
				console.log(`[videoCleanupService] Orphan ${orphanId} cleanup result:`, { counts, failures: orphanCleanFailures })

				totals.rawFiles += counts.rawFiles
				totals.hlsFiles += counts.hlsFiles
				totals.posterFiles += counts.posterFiles

				if (orphanCleanFailures.length === 0) {
					orphansCleaned += 1
				} else {
					orphanFailures.push({
						videoId: orphanId,
						title: '(orphaned)',
						errors: orphanCleanFailures,
					})
				}

				await reportProgress(job, {
					stage: 'cleaning_orphans',
					progress: Math.round(88 + (i + 1) * slice),
					current: i + 1,
					total: orphanedIds.length,
					message: `Cleaned orphaned files (${i + 1} of ${orphanedIds.length})`,
				})
			}
		} else {
			console.log('[videoCleanupService] No orphaned videos found')
		}
	} catch (error) {
		console.warn('[videoCleanupService] orphan scan failed:', error?.message || error)
		console.error('[videoCleanupService] Full orphan error:', error)
		orphanFailures.push({
			videoId: 'system',
			title: 'Orphan scan error',
			error: sanitizeCleanupError(error?.message),
		})
	}

	// Verification pass: no eligible video may leave a local artifact behind.
	// (Cloud leftovers are already counted per-video above; local existence
	// is re-checked here as the final, cheap confirmation.)
	await reportProgress(job, {
		stage: 'verifying',
		progress: 93,
		message: 'Verifying cleanup resultsâ€¦',
	})
	let verified = 0
	const verificationIssues = []
	for (const video of eligible) {
		const videoId = String(video._id)
		const rawPath = resolveLocalRawPath(video.rawFileUrl)
		const leftovers = [
			rawPath && fs.existsSync(rawPath) ? 'raw file' : null,
			fs.existsSync(path.join(HLS_ROOT_DIR, videoId)) ? 'hls directory' : null,
			fs.existsSync(path.join(POSTERS_ROOT_DIR, videoId)) ? 'posters directory' : null,
		].filter(Boolean)
		if (leftovers.length === 0) {
			verified += 1
		} else {
			verificationIssues.push({
				videoId,
				title: video.title || '',
				error: `still present after cleanup â€” ${leftovers.join(', ')}`,
			})
		}
	}

	const summary = {
		action: CLEANUP_JOB_CLEANUP_FAILED,
		checked,
		eligible: eligible.length,
		skippedRetryable,
		cleaned,
		nothingToRemove,
		orphansCleaned,
		cloudConfigured,
		totals,
		failures: [...failures, ...orphanFailures],
		verification: { verified, issues: verificationIssues.length },
		issues: verificationIssues,
	}

	await reportProgress(job, {
		stage: 'completed',
		progress: 100,
		message:
			failures.length || orphanFailures.length || verificationIssues.length
				? `Cleanup finished with ${failures.length + orphanFailures.length + verificationIssues.length} failure(s)`
				: 'Failed video files cleaned',
	})

	// Partial per-video failures are reported inside the summary (the UI
	// renders them verbatim and PostgreSQL carries the per-video audit state) â€”
	// the sweep "succeeded at sweeping". Hard errors above already threw and
	// will be retried by BullMQ.
	return summary
}

/** Dispatches one cleanup job to its pipeline by job.name. */
export const processCleanupJob = async (job) => {
	if (job.name === CLEANUP_JOB_DELETE_VIDEO) return runDeleteVideoStorage(job)
	if (job.name === CLEANUP_JOB_CLEANUP_FAILED) return runCleanupFailedVideos(job)
	throw new Error(`Unknown cleanup job type: ${job.name}`)
}

export default {
	runDeleteVideoStorage,
	runCleanupFailedVideos,
	processCleanupJob,
	hasLiveProcessingJob,
	resolveLocalRawPath,
	sanitizeCleanupError,
}

