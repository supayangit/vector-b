import express from 'express'
import { fetchActivities } from '../controllers/activityController.js'
import { verifyAdmin } from '../middlewares/verifyAdmin.js'
import { authMiddleware } from '../middlewares/authMiddleware.js'

const router = express.Router()

// GET /api/admin/activities?type=all&page=1&limit=20
router.get('/', authMiddleware, verifyAdmin, fetchActivities)

export default router
