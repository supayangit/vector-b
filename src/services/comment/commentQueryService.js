import { getVideoById } from '../../repositories/videoRepository.js'
import { countComments, listTopLevelComments, listRepliesForParents } from '../../repositories/commentRepository.js'
import { listLikedCommentIds } from '../../repositories/commentLikeRepository.js'
import { findManyUsersByIds } from '../../repositories/userRepository.js'
import { parseCursor, buildCursor } from './commentCursor.js'
import { serializeComments } from './commentSerializer.js'
import { normalizeId, serviceError, isValidCommentId } from './commentValidation.js'
import { logMemory } from './logMemory.js'

const DEFAULT_LIMIT = 18
export const MAX_PARENT_FETCH = 200
export const PARENT_FETCH_MULTIPLIER = 3
export const REPLIES_PER_PARENT_LIMIT = 100

const hydrateUsers = async (comments) => {
  const users = await findManyUsersByIds(comments.map((comment) => comment.userId))
  const byId = new Map(users.map((user) => [String(user.id), user]))
  return comments.map((comment) => ({ ...comment, userId: byId.get(String(comment.userId)) || null }))
}

export const getCommentsByVideoId = async (videoId, { userId, cursor = null, limit = DEFAULT_LIMIT } = {}) => {
  const normalizedVideoId = normalizeId(videoId, 'videoId')
  if (!(await getVideoById(normalizedVideoId))) throw serviceError('Video not found', 404)
  const safeLimit = Math.min(50, Math.max(1, Number(limit) || DEFAULT_LIMIT))
  const offsetCursor = parseCursor(cursor)
  const parentLimit = Math.max(1, Math.min(MAX_PARENT_FETCH, safeLimit * PARENT_FETCH_MULTIPLIER))
  logMemory('comments:before-topLevel')

  const [parents, parentCommentsCount, commentsCount] = await Promise.all([
    listTopLevelComments({ videoId: normalizedVideoId, cursorCreatedAt: offsetCursor?.createdAt, cursorId: offsetCursor?.id, limit: parentLimit }),
    countComments({ videoId: normalizedVideoId, parentId: null, status: 'visible' }),
    countComments({ videoId: normalizedVideoId, status: 'visible' }),
  ])
  const hydratedParents = await hydrateUsers(parents)
  if (!parents.length) return { comments: [], pagination: { limit: safeLimit, returnedItems: 0, parentCommentsCount, hasNextPage: false, nextCursor: null }, commentsCount }

  logMemory('comments:after-topLevel')
  const parentIds = parents.map((comment) => String(comment._id))
  const replies = await hydrateUsers(await listRepliesForParents({ videoId: normalizedVideoId, parentIds }))
  logMemory('comments:after-replies')
  const repliesByParent = new Map()
  replies.forEach((reply) => {
    const key = String(reply.parentId)
    if (!repliesByParent.has(key)) repliesByParent.set(key, [])
    repliesByParent.get(key).push(reply)
  })

  const selectedParents = []
  let returnedItems = 0
  for (const parent of hydratedParents) {
    const groupSize = 1 + (repliesByParent.get(String(parent._id)) || []).length
    if (groupSize > safeLimit) { selectedParents.push(parent); returnedItems = groupSize; break }
    if (returnedItems + groupSize <= safeLimit) { selectedParents.push(parent); returnedItems += groupSize } else break
  }
  const hasNextPage = parents.length > selectedParents.length
  const nextCursor = hasNextPage && selectedParents.length ? buildCursor(selectedParents.at(-1)) : null
  const selectedParentIds = new Set(selectedParents.map((parent) => String(parent._id)))
  const selectedComments = selectedParents.flatMap((parent) => [parent, ...(repliesByParent.get(String(parent._id)) || [])])
  const likes = userId && isValidCommentId(userId) ? await listLikedCommentIds({ userId, commentIds: selectedComments.map((comment) => String(comment._id)) }) : []
  return {
    comments: serializeComments(selectedComments, new Set(likes), selectedParentIds),
    pagination: { limit: safeLimit, returnedItems, parentCommentsCount, hasNextPage, nextCursor },
    commentsCount,
  }
}

export default { getCommentsByVideoId, MAX_PARENT_FETCH, PARENT_FETCH_MULTIPLIER, REPLIES_PER_PARENT_LIMIT }
