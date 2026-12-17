import express from 'express'
import {
	createVideo,
	getVideo,
	getVideoProcessingEvents,
	getVideos,
	updateVideo,
	uploadRawVideo,
	checkSlugAvailability,
	regenerateCompositeThumbnail,
	linkVideoToPost,
	unlinkVideoFromPost,
} from '../../controllers/admin/video.controller.js'
import {
	requestVideoDeletion,
	requestFailedFilesCleanup,
	getCleanupStatus,
	streamCleanupEvents,
} from '../../controllers/admin/videoCleanup.controller.js'
import { uploadRawVideo as uploadRawVideoMiddleware } from '../../middlewares/uploadMiddleware.js'

const router = express.Router()

router.get('/', getVideos)
// Slug availability check: ?slug=base&excludeId=<optional>
router.get('/slug', checkSlugAvailability)
router.post('/', createVideo)
// Multipart raw video ingestion (Milestone 1). Field name must be "video"
// to match FormData.append('video', file) on the client.
router.post('/upload', uploadRawVideoMiddleware, uploadRawVideo)

// ---- Admin storage cleanup (video-cleanup-queue) ----
// NOTE: these literal paths MUST be declared before the parameterized
// '/:id' routes below, otherwise GET /cleanup/:jobId would be captured as
// GET /:id with id="cleanup".
//
// POST /cleanup-failed            → 202 { jobId } — one bulk sweep of failed
//                                   videos' local files (documents kept).
// GET  /cleanup/:jobId            → JSON snapshot of a cleanup job.
// GET  /cleanup/:jobId/events     → SSE stream (state/done events,
//                                   heartbeats, terminal close).
router.post('/cleanup-failed', requestFailedFilesCleanup)
router.get('/cleanup/:jobId', getCleanupStatus)
router.get('/cleanup/:jobId/events', streamCleanupEvents)

// Composite thumbnail regeneration (portrait videos only). Literal path MUST
// precede the '/:id' routes below (same reason as the cleanup routes).
// Body: { left: {timestamp}, center: {timestamp}, right: {timestamp} } —
// timestamps in seconds, validated server-side.
router.post('/:id/thumbnail/composite', regenerateCompositeThumbnail)
router.put('/:id/post', linkVideoToPost)
router.delete('/:id/post', unlinkVideoFromPost)

router.get('/:id', getVideo)
// Live processing state for one video (Server-Sent Events). Long-lived by
// design: each open stream counts as ONE request against the admin rate
// limiter, progress is server-pushed (not polled), and the server closes
// the stream itself on terminal state.
router.get('/:id/events', getVideoProcessingEvents)
router.patch('/:id', updateVideo)
// Full storage purge (local files + cloud objects + database record, in that
// order). 202 { jobId }; the old doc-only DELETE behavior is retired — both
// verbs enqueue the SAME idempotent purge job, so stale clients are safe.
// POST /:id/delete is the canonical action for the admin UI.
router.post('/:id/delete', requestVideoDeletion)
router.delete('/:id', requestVideoDeletion)

export default router

