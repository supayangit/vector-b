import express from 'express'
import { getActivities, removeActivities } from '../../controllers/admin/activity.controller.js'

const router = express.Router()

// GET /admin/activity?type=all&page=1&limit=20
router.get('/', getActivities)

// DELETE /admin/activity  { ids: [] }
router.delete('/', removeActivities)

export default router
