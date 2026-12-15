import express from 'express'
import { getPlatform } from '../../controllers/admin/platform.controller.js'

const router = express.Router()

router.get('/', getPlatform)

export default router
