import { getCommentById } from '../../repositories/commentRepository.js'
import { setCommentLike } from '../../repositories/commentLikeRepository.js'
import { withTransaction } from '../../config/pg.js'
import { normalizeId, serviceError } from './commentValidation.js'

const getCommentOrThrow = async (commentId) => {
  const id = normalizeId(commentId, 'commentId')
  const comment = await getCommentById(id)
  if (!comment) throw serviceError('Comment not found', 404)
  return comment
}

export const likeComment = async ({ commentId, userId }) => {
  const comment = await getCommentOrThrow(commentId)
  const normalizedUserId = normalizeId(userId, 'userId')
  const result = await withTransaction((client) => setCommentLike({ commentId: comment._id, userId: normalizedUserId, liked: true }, client))
  return { commentId: String(comment._id), likes: result.likes, liked: true }
}

export const unlikeComment = async ({ commentId, userId }) => {
  const comment = await getCommentOrThrow(commentId)
  const normalizedUserId = normalizeId(userId, 'userId')
  const result = await withTransaction((client) => setCommentLike({ commentId: comment._id, userId: normalizedUserId, liked: false }, client))
  return { commentId: String(comment._id), likes: result.likes, liked: false }
}

export default { likeComment, unlikeComment }
