import express from 'express'
import {
	deleteAdminAction,
	getAdminActions,
	updateAdminAction,
} from '../../controllers/admin/action.controller.js'

const router = express.Router()

// GET /admin/action?type=report&filter=pending&page=1&limit=20
router.get('/', getAdminActions)
router.patch('/:id', updateAdminAction)
router.delete('/:id', deleteAdminAction)

export default router