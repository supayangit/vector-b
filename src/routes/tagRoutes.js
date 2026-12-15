import express from 'express'
import { getTags, getSingleTag, getTagVideosBySlug, getTagRelatedBySlug } from '../controllers/tagController.js'

const router = express.Router()

// GET /api/tags
// POST /api/tags
// GET /api/tags/:id
// PUT /api/tags/:id

router.get('/', getTags)
// Related route must come before /:slug/videos and /:id
router.get('/:slug/related', getTagRelatedBySlug)
// Must come before /:id to ensure /:slug/videos matches first
router.get('/:slug/videos', getTagVideosBySlug)
router.get('/:id', getSingleTag)

export default router
