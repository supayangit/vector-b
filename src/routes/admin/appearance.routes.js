import express from 'express'
import {
  getAdminAppearance,
  updateAdminAppearance,
} from '../../controllers/admin/appearance.controller.js'

const router = express.Router()

router.get('/', getAdminAppearance)
router.put('/', updateAdminAppearance)

export default router
