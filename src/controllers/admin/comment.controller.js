import {
  listAdminComments as listAdminCommentsService,
  getAdminCommentThread as getAdminCommentThreadService,
  updateAdminCommentStatus as updateAdminCommentStatusService,
  deleteAdminComment as deleteAdminCommentService,
} from '../../services/admin/comment.service.js'
import { recordActivity } from '../../services/admin/activity.service.js'

const sendError = (res, error, message) => res.status(error?.status || 500).json({
  success: false,
  message: error?.message || message,
})

export const listAdminComments = async (req, res) => {
  try {
    const result = await listAdminCommentsService(req.query)
    return res.status(200).json({
      success: true,
      data: result.comments,
      pagination: result.pagination,
    })
  } catch (error) {
    return sendError(res, error, 'Failed to fetch admin comments')
  }
}

export const getAdminCommentThread = async (req, res) => {
  try {
    const thread = await getAdminCommentThreadService(req.params.id)
    return res.status(200).json({
      success: true,
      data: thread,
    })
  } catch (error) {
    return sendError(res, error, 'Failed to fetch comment thread')
  }
}

export const updateAdminCommentStatus = async (req, res) => {
  try {
    const updated = await updateAdminCommentStatusService(req.params.id, req.body)

    const actorId = req.user?.id || req.session?.user?.id || null
    if (actorId) {
      const action = updated.status === 'hidden' ? 'COMMENT_HIDDEN' : 'COMMENT_RESTORED'
      await recordActivity({
        actorId,
        actorType: 'admin',
        action,
        entityType: 'comment',
        entityId: updated.id,
        metadata: {
          commentId: updated.id,
          videoId: updated.video?.id || null,
          affectedUserId: updated.user?.id || null,
          status: updated.status,
        },
      })
    }

    return res.status(200).json({
      success: true,
      data: updated,
    })
  } catch (error) {
    return sendError(res, error, 'Failed to update comment status')
  }
}

export const deleteAdminComment = async (req, res) => {
  try {
    const result = await deleteAdminCommentService(req.params.id)

    const actorId = req.user?.id || req.session?.user?.id || null
    if (actorId) {
      await recordActivity({
        actorId,
        actorType: 'admin',
        action: 'COMMENT_DELETED',
        entityType: 'comment',
        entityId: req.params.id,
        metadata: {
          commentId: req.params.id,
          videoId: result.videoId || null,
          affectedUserId: result.userId || null,
          deletedCount: result.deletedCount,
        },
      })
    }

    return res.status(200).json({
      success: true,
      data: result,
    })
  } catch (error) {
    return sendError(res, error, 'Failed to delete admin comment')
  }
}
