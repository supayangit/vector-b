import { Router } from 'express'
import optionalAuth from '../middlewares/optionalAuthMiddleware.js'
import { recordHeartbeat } from '../controllers/telemetryController.js'

// Telemetry ingestion routes (Phase 3 — Milestone 3). Optional auth: a valid
// Better Auth session attributes playback to the user; guests are attributed
// by sessionToken only. No requireAuth here by design — heartbeats must work
// for anonymous viewers.
const router = Router()

// POST /api/telemetry/heartbeat
router.post('/heartbeat', optionalAuth, recordHeartbeat)

export default router
