import express from 'express'
import dashboardRoutes from './dashboard.routes.js'
import categoryRoutes from './category.routes.js'
import tagRoutes from './tag.routes.js'
import videoRoutes from './video.routes.js'
import userRoutes from './user.routes.js'
import activityRoutes from './activity.routes.js'
import platformRoutes from './platform.routes.js'
import actionRoutes from './action.routes.js'
import commentsRoutes from './comments.routes.js'
import analyticsRoutes from './analytics.routes.js'
import diagnosticsRoutes from './diagnostics.routes.js'
import appearanceRoutes from './appearance.routes.js'
import postsRoutes from './posts.routes.js'
import verifyAdmin from '../../middlewares/verifyAdmin.js'

const router = express.Router()
router.use(verifyAdmin) // Apply the verifyAdmin middleware to all routes in this router

router.use('/', dashboardRoutes)
router.use('/categories', categoryRoutes)
router.use('/tags', tagRoutes)
router.use('/videos', videoRoutes)
router.use('/users', userRoutes)
router.use('/activities', activityRoutes)
router.use('/platform', platformRoutes)
router.use('/action', actionRoutes)
router.use('/comments', commentsRoutes)
router.use('/analytics', analyticsRoutes)
router.use('/diagnostics', diagnosticsRoutes)
router.use('/appearance', appearanceRoutes)
router.use('/', postsRoutes)

export default router
