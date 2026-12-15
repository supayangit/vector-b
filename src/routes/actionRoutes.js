import express from 'express'
import { performAction } from '../controllers/actionController.js'
import { requireAuth } from '../middlewares/authMiddleware.js'

const router = express.Router()

router.post('/', requireAuth, performAction)

export default router
