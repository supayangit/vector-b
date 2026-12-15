import express from 'express'
import {
  listAdminComments,
  getAdminCommentThread,
  updateAdminCommentStatus,
  deleteAdminComment,
} from '../../controllers/admin/comment.controller.js'

const router = express.Router()

router.get('/', listAdminComments)
router.get('/:id/thread', getAdminCommentThread)
router.patch('/:id/status', updateAdminCommentStatus)
router.delete('/:id', deleteAdminComment)

export default router
