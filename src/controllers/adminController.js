// Admin Controller
// - getVideoAnalytics (Phase 3 — Milestone 3: telemetry retention analytics)
//
// NOTE: the active admin feature controllers live in src/controllers/admin/*
// (matching routes/admin/*.routes.js). This legacy placeholder re-exports the
// telemetry analytics handler so the legacy import path stays meaningful.
import { getVideoAnalytics } from './admin/analytics.controller.js'

const adminController = { getVideoAnalytics }

export { getVideoAnalytics, adminController }

export default adminController

