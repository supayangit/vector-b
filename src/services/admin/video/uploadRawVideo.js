import path from 'path'
import { createVideo, updateVideoFields } from '../../../repositories/videoRepository.js'
import { generateUniqueVideoSlug, findAvailableNumericSlug } from './utils.js'
import { addTranscodeJob } from '../../../queues/videoQueue.js'
import { isS3Configured } from '../../../config/s3Client.js'
import { uploadFile } from '../../video/storageService.js'
import { buildVideoCloudPrefix } from '../../video/storageService.js'
import { registerJobMapping } from '../../../queues/videoProcessingEvents.js'
import { adjustCategoryUsage, adjustTagUsage, normalizeCategoryIds, normalizeTagIds, withVideoMetadataTransaction } from './utils.js'

const parseIdInput = (value) => {
	if (Array.isArray(value)) return value
	if (typeof value !== 'string' || !value.trim()) return []
	try {
		const parsed = JSON.parse(value)
		if (Array.isArray(parsed)) return parsed
	} catch {
		// Multipart clients commonly send comma-separated ID strings.
	}
	return value.split(',').map((id) => id.trim()).filter(Boolean)
}

// Milestone 1: persist just enough to track the raw upload through the
// (future) FFmpeg/HLS pipeline. hlsMasterUrl / thumbnailUrl are intentionally
// blank here - they get filled in once transcoding (a later milestone)
// produces them. If the upload is not yet confirmed with metadata, the doc
// stays as `status: 'draft'` and can be finalized later.
export const uploadRawVideo = async ({ file, body = {}, uploaderId }) => {
	if (!file) {
		throw Object.assign(new Error('No video file was uploaded'), { statusCode: 400 })
	}

	const fallbackTitle = path.basename(file.originalname || file.filename || 'untitled-video')
		.replace(/\.[^/.]+$/, '')
		|| 'Untitled video'

	const title = String(body.title || fallbackTitle).trim() || fallbackTitle
	const categoryIds = normalizeCategoryIds(parseIdInput(body.categoryIds))
	const rawTags = body.tagIds ?? body.tags
	const tagIds = normalizeTagIds(parseIdInput(rawTags))
	const status = 'processing'

	let savedVideo = null
	const maxAttempts = 6
	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		const slugCandidate = attempt === 0
			? await generateUniqueVideoSlug(title)
			: await findAvailableNumericSlug(title)

		const videoData = {
			title,
			slug: slugCandidate,
			description: body.description || '',
			categoryIds,
			tagIds,
			uploaderId,
			status,
			processingProgress: 0,
			rawFileUrl: file.path,
			hlsMasterUrl: '',
			thumbnailUrl: '',
		}

		try {
			savedVideo = await withVideoMetadataTransaction(async (executor) => {
				const video = await createVideo(videoData, executor)
				await adjustCategoryUsage(categoryIds, 1, executor)
				await adjustTagUsage(tagIds, 1, executor)
				return video
			})
			break
		} catch (err) {
			const isDup = err && (err.code === '23505' || err.code === 11000)
			if (!isDup) throw err
			if (attempt === maxAttempts - 1) throw err
		}
	}

	if (!savedVideo) throw new Error('Failed to save video after multiple attempts')

	try {
		// Persist raw source to durable storage WHEN configured. This ensures
		// the worker can recover the source after a restart. Upload is
		// best-effort and only performed when S3/R2 is configured.
		let rawCloudKey = null
		if (isS3Configured()) {
			try {
				const cloudPrefix = buildVideoCloudPrefix(savedVideo._id)
				const remoteKey = `${cloudPrefix}/raw/${path.basename(file.path)}`
				await uploadFile(file.path, remoteKey)
				rawCloudKey = remoteKey
				// Update the Video doc so the durable key is recorded for recovery.
				await updateVideoFields(savedVideo._id, { rawFileUrl: remoteKey }).catch(() => {})
				console.log(`[uploadRawVideo] uploaded raw to cloud key=${remoteKey} video=${savedVideo._id}`)
			} catch (uploadErr) {
				console.error('[uploadRawVideo] Failed to upload raw to cloud storage:', uploadErr)
			}
		}

		const enqueueStart = Date.now()
		const job = await addTranscodeJob({
			videoId: String(savedVideo._id),
			rawFilePath: file.path,
			rawCloudKey,
		})
		console.log(`[uploadRawVideo] Enqueued transcode job id=${job?.id} video=${savedVideo._id} elapsedMs=${Date.now()-enqueueStart}`)

		// Persist the BullMQ job id so the stale-processing reconciliation
		// sweep can look up this video's queue state later. Best-effort: if
		// this write fails, the sweep still recovers via rawFileUrl.
		if (job?.id) {
			// Pre-seed the SSE bridge's jobId→videoId map so the first progress
			// event needs no Redis job lookup.
			registerJobMapping(job.id, String(savedVideo._id))
			await updateVideoFields(savedVideo._id, { processingJobId: String(job.id), processingStage: 'queued' }).catch((dbErr) => {
				console.error('[uploadRawVideo] Failed to persist processingJobId:', dbErr)
			})
		}

		return {
			id: savedVideo._id,
			title: savedVideo.title,
			slug: savedVideo.slug,
			status: savedVideo.status,
			rawFileUrl: savedVideo.rawFileUrl,
			rawFileName: file.filename,
			rawFileSize: file.size,
			createdAt: savedVideo.createdAt,
			jobId: job?.id,
		}
	} catch (queueError) {
		await updateVideoFields(savedVideo._id,
				{
					status: 'failed',
					processingProgress: 0,
					processingError: queueError.message || 'Failed to enqueue video for processing',
				}).catch((dbErr) => {
			console.error('[uploadRawVideo] Failed to persist enqueue failure:', dbErr)
		})

		const wrappedError = new Error(`Video created but failed to enqueue for processing: ${queueError.message}`)
		wrappedError.statusCode = 500
		throw wrappedError
	}
}
