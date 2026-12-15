import { fromNodeHeaders } from 'better-auth/node'
import { getAuth } from '../config/betterAuth.js'
import {
  createComment,
  deleteComment,
  getCommentsByVideoId,
  likeComment,
  unlikeComment,
} from '../services/commentService.js'

const resolveUser = async (req) => {
  if (req.user) return req.user
  try {
    const session = await getAuth().api.getSession({ headers: fromNodeHeaders(req.headers) })
    return session?.user || null
  } catch {
    return null
  }
}

const sendError = (res, error, fallback) => res.status(error.status || 500).json({
  success: false,
  message: error.status ? error.message : fallback,
})

export const getComments = async (req, res) => {
  try {
    const user = await resolveUser(req)
    const result = await getCommentsByVideoId(req.params.videoId, {
      userId: user?.id || user?._id,
      page: req.query.page,
      limit: req.query.limit,
      cursor: req.query.cursor,
    })
    return res.status(200).json({ success: true, data: result.comments, pagination: result.pagination, commentsCount: result.commentsCount })
  } catch (error) {
    return sendError(res, error, 'Failed to fetch comments')
  }
};

export const addComment = async (req, res) => {
  try {
    const user = await resolveUser(req)
    if (!user) return res.status(401).json({ success: false, message: 'Unauthorized' })
    const result = await createComment({
      videoId: req.params.videoId,
      userId: user.id || user._id,
      text: req.body?.text,
      parentId: req.body?.parentId || null,
    })
    return res.status(201).json({ success: true, data: result.comment, commentsCount: result.commentsCount })
  } catch (error) {
    return sendError(res, error, 'Failed to post comment')
  }
};

export const removeComment = async (req, res) => {
  try {
    const user = await resolveUser(req)
    if (!user) return res.status(401).json({ success: false, message: 'Unauthorized' })
    const result = await deleteComment({
      commentId: req.params.id,
      userId: user.id || user._id,
      userRole: user.role,
    })
    return res.status(200).json({ success: true, data: result, commentsCount: result.commentsCount })
  } catch (error) {
    return sendError(res, error, 'Failed to delete comment')
  }
}

const commentLikeAction = (action) => async (req, res) => {
  try {
    const user = await resolveUser(req)
    if (!user) return res.status(401).json({ success: false, message: 'Unauthorized' })
    const result = await action({ commentId: req.params.id, userId: user.id || user._id })
    return res.status(200).json({ success: true, data: result })
  } catch (error) {
    console.error(`[COMMENT-LIKE] ${req.method} failed comment=${req.params.id}: ${error?.stack || error}`)
    return sendError(res, error, 'Failed to update comment like')
  }
}

export const like = commentLikeAction(likeComment)
export const unlike = commentLikeAction(unlikeComment)

export default { getComments, addComment, removeComment, like, unlike };
