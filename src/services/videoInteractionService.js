import { listInteractions, upsertInteraction, getInteractionState as getPgInteractionState, listInteractionVideos } from '../repositories/interactionRepository.js'
import { listSavedVideosForUser } from '../repositories/saveRepository.js'
import { listVideosByIds } from '../repositories/videoRepository.js'
import { withTransaction } from '../config/pg.js'
import { transformVideoToSchema } from './video/videoService.js'
import { isValidId } from '../utils/id.js'

const defaultState = { liked: false, disliked: false, saved: false, reaction: null, reported: false, commented: false }
const withUploader = (video) => video ? ({ ...video, uploaderId: video.uploader || null }) : null
const pageShape = (page, limit, totalItems, data) => {
  const totalPages = Math.max(1, Math.ceil(totalItems / limit))
  return { success: true, data, pagination: { page, limit, totalItems, totalPages, hasPrevPage: page > 1, hasNextPage: page < totalPages } }
}

export const getAllVideoInteractions = async () => listInteractions()
export const getVideoInteractionsByUser = async (userId) => !userId || !isValidId(userId) ? [] : listInteractions({ userId })

export const createVideoInteraction = async ({ userId, videoId, interaction }) => {
  if (!userId || !videoId || !isValidId(userId) || !isValidId(videoId)) throw new Error('Invalid userId or videoId')
  const normalizedInteraction = ['liked', 'disliked'].includes(interaction) ? interaction : null
  return withTransaction((client) => upsertInteraction({ userId, videoId, interaction: normalizedInteraction }, client))
}

export const getInteractionState = async (videoId, userId) => {
  if (!videoId || !userId || !isValidId(videoId) || !isValidId(userId)) return { ...defaultState }
  return getPgInteractionState(videoId, userId)
}

export const getInteractionVideos = async ({ type = 'liked', page = 1, limit = 48, userId } = {}) => {
  const normalizedType = String(type || 'liked').toLowerCase()
  const resolvedType = new Set(['liked', 'saved', 'disliked']).has(normalizedType) ? normalizedType : 'liked'
  const currentPage = Math.max(1, Number(page) || 1)
  const currentLimit = Math.max(1, Number(limit) || 48)
  if (resolvedType !== 'saved' && userId && !isValidId(userId)) return pageShape(currentPage, currentLimit, 0, [])

  if (resolvedType === 'saved') {
    if (!userId || !isValidId(userId)) return pageShape(currentPage, currentLimit, 0, [])
    const result = await listSavedVideosForUser({ userId, page: currentPage, limit: currentLimit })
    return pageShape(currentPage, currentLimit, result.totalItems, result.videos.map((video) => transformVideoToSchema(withUploader(video))))
  }

  const result = await listInteractionVideos({ userId, interaction: resolvedType, page: currentPage, limit: currentLimit })
  const videos = await listVideosByIds(result.videoIds, { publishedOnly: true })
  const byId = new Map(videos.map((video) => [String(video._id), video]))
  const ordered = result.videoIds.map((id) => byId.get(String(id))).filter(Boolean).map((video) => transformVideoToSchema(withUploader(video)))
  return pageShape(currentPage, currentLimit, result.total, ordered)
}

export default { getAllVideoInteractions, getVideoInteractionsByUser, createVideoInteraction, getInteractionState, getInteractionVideos }
