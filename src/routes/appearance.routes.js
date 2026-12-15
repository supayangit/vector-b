import express from 'express'
import { getActiveAppearance } from '../controllers/appearance.controller.js'

const router = express.Router()

router.get('/', getActiveAppearance)

export default router
