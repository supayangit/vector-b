import { Router } from 'express'
import { getVideoAnalytics } from '../../controllers/admin/analytics.controller.js'

// Admin telemetry analytics routes (Phase 3 — Milestone 3). Admin-only
// enforcement lives on the parent admin router (verifyAdmin).
const router = Router()

// GET /api/admin/analytics/video/:id — retention heatmap + global stats
router.get('/video/:id', getVideoAnalytics)

export default router
