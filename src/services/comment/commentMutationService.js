import { createComment as insertComment, getCommentById, deleteCommentWithReplies, countComments, incrementCommentCounter } from '../../repositories/commentRepository.js'
import { getVideoById, incrementVideoCounter } from '../../repositories/videoRepository.js'
import { findUserById } from '../../repositories/userRepository.js'
import { withTransaction } from '../../config/pg.js'
import { isAdminRole } from '../../middlewares/authMiddleware.js'
import { normalizeId, normalizeText, serviceError } from './commentValidation.js'

export const createComment = async ({ videoId, userId, text, parentId = null }) => {
  const normalizedVideoId = normalizeId(videoId, 'videoId')
  const normalizedUserId = normalizeId(userId, 'userId')
  const normalizedText = normalizeText(text)
  const normalizedParentId = parentId ? normalizeId(parentId, 'parentId') : null
  const video = await getVideoById(normalizedVideoId)
  if (!video) throw serviceError('Video not found', 404)
  if (normalizedParentId) {
    const parent = await getCommentById(normalizedParentId)
    if (!parent || parent.videoId !== normalizedVideoId) throw serviceError('Parent comment not found for this video', 404)
    if (parent.parentId) throw serviceError('Replies cannot have replies')
  }

  const result = await withTransaction(async (client) => {
    const comment = await insertComment({ videoId: normalizedVideoId, userId: normalizedUserId, text: normalizedText, parentId: normalizedParentId }, client)
    await incrementVideoCounter(normalizedVideoId, 'commentsCount', 1, client)
    if (normalizedParentId) await incrementCommentCounter(normalizedParentId, 'replyCount', 1, client)
    return { comment, commentsCount: await countComments({ videoId: normalizedVideoId }, client) }
  })
  const user = await findUserById(result.comment.userId)
  const comment = result.comment
  return {
    comment: {
      ...comment, id: String(comment._id), date: comment.createdAt,
      user: user ? { id: user.id, name: user.name, image: user.image } : null,
      userId: comment.userId, liked: false, replies: [],
    },
    commentsCount: result.commentsCount,
  }
}

export const deleteComment = async ({ commentId, userId, userRole }) => {
  const normalizedCommentId = normalizeId(commentId, 'commentId')
  const normalizedUserId = normalizeId(userId, 'userId')
  const comment = await getCommentById(normalizedCommentId)
  if (!comment) throw serviceError('Comment not found', 404)
  const video = await getVideoById(comment.videoId)
  const canDelete = String(comment.userId) === String(normalizedUserId)
    || String(video?.uploaderId) === String(normalizedUserId)
    || isAdminRole(userRole) || userRole === 'moderator'
  if (!canDelete) throw serviceError('You are not authorized to delete this comment', 403)
  return withTransaction(async (client) => {
    const result = await deleteCommentWithReplies(normalizedCommentId, client)
    return { deletedCount: result.deletedCount, commentsCount: result.commentsCount }
  })
}

export default { createComment, deleteComment }
