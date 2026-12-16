import express from 'express'
import userRoutes from './userRoutes.js'
import videoRoutes from './videoRoutes.js'
import categoryRoutes from './categoryRoutes.js'
import tagRoutes from './tagRoutes.js'
import commentRoutes from './commentRoutes.js'
import videoInteractionRoutes from './videoInteractionRoutes.js'
import actionRoutes from './actionRoutes.js'
import watchHistoryRoutes from './watchHistoryRoutes.js'
import recommendationRoutes from './recommendationRoutes.js'
import telemetryRoutes from './telemetryRoutes.js'
import billingRoutes from './billingRoutes.js'
import adminRoutes from './admin/index.js'
import appearanceRoutes from './appearance.routes.js'
import quoteRoutes from './quoteRoutes.js'
import topicRoutes from './topicRoutes.js'

const router = express.Router()

// NOTE: no '/auth' mount here — ALL authentication is handled by Better Auth
// through the app.all(/^\/api\/auth\/.*$/) catch-all in app.js. A '/auth'
// sub-router would never receive traffic (the wildcard wins first).
router.use('/users', userRoutes)
router.use('/videos', videoRoutes) //done with mock
router.use('/categories', categoryRoutes) //done mock
router.use('/tags', tagRoutes) //done mock
router.use('/comments', commentRoutes) //done mock nested comment of videos
router.use('/video-interactions', videoInteractionRoutes)
router.use('/action', actionRoutes)
router.use('/watch-history', watchHistoryRoutes)
router.use('/recommendations', recommendationRoutes)
router.use('/telemetry', telemetryRoutes)
router.use('/billing', billingRoutes)
router.use('/appearance', appearanceRoutes)
router.use('/quotes', quoteRoutes)
router.use('/topics', topicRoutes)
router.use('/admin', adminRoutes)

export default router
