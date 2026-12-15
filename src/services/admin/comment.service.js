import { listAdminComments as listPgComments, getAdminCommentThread as getPgCommentThread, getCommentById, updateComment, deleteCommentWithReplies } from '../../repositories/commentRepository.js'
import { withTransaction } from '../../config/pg.js'
import { isValidId } from '../../utils/id.js'

const serviceError = (message, status = 400) => Object.assign(new Error(message), { status })
const normalizeId = (value, name) => {
  if (!isValidId(String(value || ''))) throw serviceError(`Invalid ${name}`, 400)
  return String(value)
}
const sanitizeAdminComment = (comment) => comment && ({
  id: String(comment._id || comment.id), text: comment.text, likes: Number(comment.likes || 0),
  replyCount: Number(comment.replyCount || 0), status: comment.status || 'visible', isReported: Boolean(comment.isReported),
  parentId: comment.parentId ? String(comment.parentId) : null, createdAt: comment.createdAt, updatedAt: comment.updatedAt,
  user: comment.user || null, video: comment.video || null,
})

export const listAdminComments = async (filters = {}) => {
  const page = Math.max(1, Number(filters.page) || 1)
  const limit = Math.min(100, Math.max(1, Number(filters.limit) || 20))
  const status = String(filters.status || 'all').toLowerCase()
  const reported = String(filters.reported || 'all').toLowerCase()
  const type = String(filters.type || 'all').toLowerCase()
  if (status !== 'all' && !['visible', 'hidden'].includes(status)) throw serviceError('Invalid status filter', 400)
  if (reported !== 'all' && !['reported', 'notreported'].includes(reported)) throw serviceError('Invalid reported filter', 400)
  if (type !== 'all' && !['parent', 'reply'].includes(type)) throw serviceError('Invalid type filter', 400)
  const videoId = filters.videoId ? normalizeId(filters.videoId, 'videoId') : undefined
  const result = await listPgComments({ page, limit, search: String(filters.search || '').trim(), status: status === 'all' ? '' : status, reported, type, sort: filters.sort || 'newest', videoId })
  const comments = result.comments.map((comment) => sanitizeAdminComment({ ...comment, user: comment.user, video: comment.video }))
  const totalPages = Math.ceil(result.total / limit)
  return { comments, pagination: { page, limit, returnedItems: comments.length, totalItems: result.total, totalPages, hasNextPage: page < totalPages } }
}

export const getAdminCommentThread = async (id) => {
  const commentId = normalizeId(id, 'commentId')
  const result = await getPgCommentThread(commentId)
  if (!result) throw serviceError('Comment not found', 404)
  return { ...sanitizeAdminComment(result), replies: result.replies.map(sanitizeAdminComment) }
}

export const updateAdminCommentStatus = async (id, payload = {}) => {
  const commentId = normalizeId(id, 'commentId')
  const nextStatus = String(payload?.status || '').trim().toLowerCase()
  if (!['visible', 'hidden'].includes(nextStatus)) throw serviceError('Comment status must be either visible or hidden', 400)
  if (!(await getCommentById(commentId))) throw serviceError('Comment not found', 404)
  const updated = await updateComment(commentId, { status: nextStatus })
  const thread = await getPgCommentThread(updated.parentId || updated._id)
  const selected = updated.parentId ? thread?.replies.find((reply) => reply._id === commentId) : thread
  return sanitizeAdminComment(selected)
}

export const deleteAdminComment = async (id) => {
  const commentId = normalizeId(id, 'commentId')
  if (!(await getCommentById(commentId))) throw serviceError('Comment not found', 404)
  const result = await withTransaction((client) => deleteCommentWithReplies(commentId, client))
  return { deletedCount: result.deletedCount, deletedCommentIds: result.deletedCommentIds, videoId: result.videoId, userId: result.userId || null, commentsCount: result.commentsCount }
}

export default { listAdminComments, getAdminCommentThread, updateAdminCommentStatus, deleteAdminComment }
