import {
	createAdminVideo,
	deleteAdminVideo,
	getAdminVideoById,
	listAdminVideos,
	updateAdminVideo,
	uploadRawVideo as uploadRawVideoService,
	regenerateVideoComposite,
	validateCompositePayload,
} from '../../services/admin/video.service.js'
import { findAvailableNumericSlug } from '../../services/admin/video/utils.js'
import { streamVideoProcessing } from '../../services/admin/video/videoProcessingStream.js'
import { recordActivity } from '../../services/admin/activity.service.js'
import fs from 'fs'
import { linkVideoToPost as linkVideoToPostService, unlinkVideoFromPost as unlinkVideoFromPostService } from '../../services/admin/postService.js'

const removeStagedUpload = async (filePath) => {
	if (!filePath) return
	try {
		await fs.promises.unlink(filePath)
	} catch (error) {
		if (error?.code !== 'ENOENT') console.error('[AdminVideos] Failed to remove staged upload:', error.message)
	}
}

const sendError = (res, error, message) => res.status(error.statusCode || error.status || (error.code === '23505' ? 409 : error.code === '23503' || error.code === '22P02' ? 400 : 500)).json({
	success: false,
	message: error.message || message,
})

export const getVideos = async (req, res) => {
	try {
		console.log('[AdminVideos] Request query:', req.query)
		const result = await listAdminVideos(req.query)
		console.log('[AdminVideos] Returning', (result?.videos || []).length, 'videos', { query: req.query })
		return res.status(200).json({ success: true, data: result.videos, pagination: result.pagination })
	} catch (error) {
		return sendError(res, error, 'Failed to fetch admin videos')
	}
}

export const checkSlugAvailability = async (req, res) => {
	try {
		const candidate = String(req.query.slug || '').trim()
		const excludeId = req.query.excludeId || null
		if (!candidate) return res.status(400).json({ success: false, message: 'Missing slug parameter' })

		const availableSlug = await findAvailableNumericSlug(candidate, excludeId)
		const isAvailable = availableSlug === candidate

		return res.status(200).json({ success: true, available: isAvailable, slug: availableSlug })
	} catch (error) {
		console.error('[checkSlugAvailability] error', error)
		return res.status(500).json({ success: false, message: 'Failed to check slug' })
	}
}

export const getVideo = async (req, res) => {
	try {
		const video = await getAdminVideoById(req.params.id)
		if (!video) return res.status(404).json({ success: false, message: 'Video not found' })
		return res.status(200).json({ success: true, data: video })
	} catch (error) {
		return sendError(res, error, 'Failed to fetch admin video')
	}
}

export const linkVideoToPost = async (req, res) => {
	try {
		const result = await linkVideoToPostService(req.params.id, req.body?.quoteId)
		if (!result) return res.status(404).json({ success: false, message: 'Video or post not found' })
		return res.status(200).json({ success: true, data: result, message: 'Video linked to post' })
	} catch (error) {
		return sendError(res, error, 'Failed to link video to post')
	}
}

export const unlinkVideoFromPost = async (req, res) => {
	try {
		const result = await unlinkVideoFromPostService(req.params.id)
		if (!result) return res.status(404).json({ success: false, message: 'Video not found' })
		return res.status(200).json({ success: true, data: result, message: 'Video unlinked from post' })
	} catch (error) {
		return sendError(res, error, 'Failed to unlink video from post')
	}
}

/**
 * Server-Sent Events stream of live processing state for one video
 * (verifyAdmin has already run). On success the response never returns
 * JSON — the stream service flushes SSE headers immediately. JSON errors
 * here are only possible before the headers were flushed (bad id, unknown
 * video, DB failure on the initial read); a mid-stream failure is handled
 * inside the service by closing the connection.
 */
export const getVideoProcessingEvents = async (req, res) => {
	try {
		await streamVideoProcessing(req, res, req.params.id)
	} catch (error) {
		console.error('[AdminVideos] Processing stream failed:', error)
		if (!res.headersSent) {
			return res.status(500).json({ success: false, message: 'Failed to start processing stream' })
		}
		res.end()
	}
}

export const createVideo = async (req, res) => {
	try {
		// Get uploaderId from authenticated user
		const uploaderId = req.user?.id || req.session?.user?.id
		
		if (!uploaderId) {
			return res.status(401).json({
				success: false,
				message: 'User not authenticated',
			})
		}

		// Validate required fields
		const { title, videoUrl, hlsMasterUrl, thumbnail, thumbnailUrl, categoryIds } = req.body
		const status = req.body.status || 'published'

		if (!title || !title.trim()) {
			return res.status(400).json({
				success: false,
				message: 'Title is required',
			})
		}

		const hlsUrl = videoUrl || hlsMasterUrl
		const thumbUrl = thumbnail || thumbnailUrl

		if (!hlsUrl || !hlsUrl.trim()) {
			return res.status(400).json({
				success: false,
				message: 'HLS Master URL is required',
			})
		}

		if (!thumbUrl || !thumbUrl.trim()) {
			return res.status(400).json({
				success: false,
				message: 'Thumbnail URL is required',
			})
		}

		if (status === 'published' && (!Array.isArray(categoryIds) || categoryIds.length === 0)) {
			return res.status(400).json({
				success: false,
				message: 'At least one category is required to publish a video',
			})
		}

		const video = await createAdminVideo(req.body, uploaderId)

		// Record activity: admin uploaded a video
		try {
			await recordActivity({
				actorId: uploaderId,
				actorType: 'admin',
				action: 'video_uploaded',
				entityType: 'video',
				entityId: video._id,
				metadata: { title: video.title },
			})
		} catch (err) {
			console.error('Failed to record activity for video upload', err)
		}
		return res.status(201).json({ success: true, data: video, message: 'Video created successfully' })
	} catch (error) {
		console.error('[Admin Video Controller] Error creating video:', error)
		return sendError(res, error, 'Failed to create admin video')
	}
}

// Milestone 1: accepts a raw multipart video upload (already written to
// uploads/raw/ by uploadMiddleware), creates a Video doc with
// status: "processing", and hands back its ID so the client can poll /
// attach it to further processing steps later.
export const uploadRawVideo = async (req, res) => {
	try {
		const reqStart = Date.now()
		console.log('[AdminVideos] uploadRawVideo request received', { file: req.file?.path, size: req.file?.size, originalname: req.file?.originalname })
		const uploaderId = req.user?.id || req.session?.user?.id

		if (!uploaderId) {
			// Clean up the file we already wrote to disk since we're rejecting the request
			await removeStagedUpload(req.file?.path)
			return res.status(401).json({
				success: false,
				message: 'User not authenticated',
			})
		}

		const serviceStart = Date.now()
		const video = await uploadRawVideoService({
			file: req.file,
			body: req.body,
			uploaderId,
		})
		console.log('[AdminVideos] uploadRawVideo service completed', { videoId: video?.id, jobId: video?.jobId, elapsedMs: Date.now() - serviceStart, totalMs: Date.now() - reqStart })

		try {
			await recordActivity({
				actorId: uploaderId,
				actorType: 'admin',
				action: 'video_uploaded',
				entityType: 'video',
				entityId: video.id,
				metadata: { title: video.title },
			})
		} catch (err) {
			console.error('Failed to record activity for raw video upload', err)
		}

		return res.status(202).json({
			success: true,
			data: video,
			message: 'Video uploaded and queued for processing',
		})
	} catch (error) {
		// Validation errors from the service (missing title/category/file)
		// carry a statusCode; anything else is a genuine server error.
		await removeStagedUpload(req.file?.path)
		console.error('[Admin Video Controller] Error uploading raw video:', error)
		return res.status(error.statusCode || 500).json({
			success: false,
			message: error.message || 'Failed to upload video',
		})
	}
}

export const updateVideo = async (req, res) => {
	try {
		const video = await updateAdminVideo(req.params.id, req.body)
		if (!video) return res.status(404).json({ success: false, message: 'Video not found' })

		// Record activity: admin updated video metadata or status
		try {
			const actorId = req.user?.id || req.session?.user?.id || null
			if (actorId) {
				if (req.body.status && req.body.status === 'published') {
					await recordActivity({
						actorId,
						actorType: 'admin',
						action: 'video_published',
						entityType: 'video',
						entityId: video._id,
						metadata: { title: video.title },
					})
				} else {
					await recordActivity({
						actorId,
						actorType: 'admin',
						action: 'video_updated',
						entityType: 'video',
						entityId: video._id,
						metadata: { title: video.title },
					})
				}
			}
		} catch (err) {
			console.error('Failed to record activity for video update', err)
		}
		return res.status(200).json({ success: true, data: video, message: 'Video updated successfully' })
	} catch (error) {
		return sendError(res, error, 'Failed to update admin video')
	}
}

export const deleteVideo = async (req, res) => {
	try {
		const video = await deleteAdminVideo(req.params.id)
		if (!video) return res.status(404).json({ success: false, message: 'Video not found' })

		// Record activity: admin deleted video
		try {
			const actorId = req.user?.id || req.session?.user?.id || null
			if (actorId) {
				await recordActivity({
					actorId,
					actorType: 'admin',
					action: 'video_deleted',
					entityType: 'video',
					entityId: video._id,
					metadata: { title: video.title },
				})
			}
		} catch (err) {
			console.error('Failed to record activity for video delete', err)
		}
		return res.status(200).json({ success: true, data: video, message: 'Video deleted successfully' })
	} catch (error) {
		return sendError(res, error, 'Failed to delete admin video')
	}
}

/**
 * POST /admin/videos/:id/thumbnail/composite
 * Regenerates the portrait 3-frame composite thumbnail with admin-chosen
 * source timestamps. Validated + executed server-side; the client never
 * supplies image URLs.
 */
export const regenerateCompositeThumbnail = async (req, res) => {
	try {
		const compositeConfig = validateCompositePayload(req.body)
		if (compositeConfig.error) {
			return res.status(400).json({ success: false, message: compositeConfig.error })
		}

		const result = await regenerateVideoComposite(req.params.id, compositeConfig)
		if (!result) return res.status(404).json({ success: false, message: 'Video not found' })

		return res.status(200).json({
			success: true,
			data: {
				thumbnailUrl: result.thumbnailUrl,
				thumbnailKind: result.thumbnailKind,
				compositeConfig: result.compositeConfig,
				oldThumbnailDeleteFailed: result.oldThumbnailDeleteFailed,
			},
			message: 'Composite thumbnail regenerated',
		})
	} catch (error) {
		return res.status(error.statusCode || 500).json({
			success: false,
			message: error.message || 'Failed to regenerate composite thumbnail',
		})
	}
}
