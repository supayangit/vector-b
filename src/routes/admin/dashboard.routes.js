import express from 'express'
import {
	getActivity,
	getDashboard,
	getMetrics,
} from '../../controllers/admin/dashboard.controller.js'

const router = express.Router()

router.get('/metrics', getMetrics)
router.get('/activity', getActivity)
router.get('/dashboard', getDashboard)

export default router
