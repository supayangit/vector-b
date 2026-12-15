import { listWatchHistory, findWatchHistoryEntry, listWatchHistoryVideosForUser, upsertWatchHistory } from '../repositories/watchHistoryRepository.js'
import { getVideoById } from '../repositories/videoRepository.js'
import { transformVideoToSchema } from './video/videoService.js'
import { isValidId } from '../utils/id.js'

const normalizePagination = (page = 1, limit = 48) => {
  const currentPage = Math.max(1, Number(page) || 1)
  const currentLimit = Math.max(1, Number(limit) || 48)
  return { currentPage, currentLimit, skip: (currentPage - 1) * currentLimit }
}
const toNumberOrZero = (value) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0
}
const withUploader = (video) => video ? ({ ...video, uploaderId: video.uploader || null }) : null

export const getAllWatchHistory = async () => listWatchHistory({ limit: 500, order: 'recent' })
export const getWatchHistoryByUser = async (userId) => !userId || !isValidId(userId) ? [] : listWatchHistory({ userId, limit: 500, order: 'recent' })
export const getWatchHistoryEntryForUser = async (userId, videoId) => !userId || !videoId || !isValidId(userId) || !isValidId(videoId) ? null : findWatchHistoryEntry(userId, videoId)

export const getWatchHistoryVideosForUser = async (userId, { page = 1, limit = 48 } = {}) => {
  if (!userId || !isValidId(userId)) return { success: true, data: [], pagination: { page: 1, limit: 48, totalItems: 0, totalPages: 1, hasPrevPage: false, hasNextPage: false } }
  const { currentPage, currentLimit, skip } = normalizePagination(page, limit)
  const history = await listWatchHistoryVideosForUser({ userId, page: currentPage, limit: currentLimit })
  const data = history.items.map(({ video, watchHistory }) => ({
    ...transformVideoToSchema(withUploader(video)),
    watchHistory: {
      progress: toNumberOrZero(watchHistory.progress), duration: toNumberOrZero(watchHistory.duration),
      completed: Boolean(watchHistory.completed), watchedAt: watchHistory.watchedAt, userId: String(watchHistory.userId),
    },
  }))
  const totalPages = Math.max(1, Math.ceil(history.total / currentLimit))
  return { success: true, data, pagination: { page: currentPage, limit: currentLimit, totalItems: history.total, totalPages, hasPrevPage: currentPage > 1, hasNextPage: currentPage < totalPages } }
}

export const getWatchHistoryVideos = async ({ page = 1, limit = 48, userId } = {}) => {
  if (!userId) return { success: true, data: [], pagination: { page: 1, limit: 48, totalItems: 0, totalPages: 1, hasPrevPage: false, hasNextPage: false } }
  return getWatchHistoryVideosForUser(userId, { page, limit })
}

export const addOrUpdateWatchEntry = async (entry = {}) => {
  const userId = String(entry.userId || '')
  const videoId = String(entry.videoId || '')
  if (!userId || !videoId || !isValidId(userId) || !isValidId(videoId)) throw new Error('Valid userId and videoId are required')
  if (!(await getVideoById(videoId))) throw new Error('Video not found')
  const progress = toNumberOrZero(entry.progress)
  const duration = toNumberOrZero(entry.duration)
  return upsertWatchHistory({ userId, videoId, progress, duration, completed: Boolean(entry.completed), watchedAt: new Date() })
}

export default { getAllWatchHistory, getWatchHistoryByUser, getWatchHistoryEntryForUser, getWatchHistoryVideosForUser, getWatchHistoryVideos, addOrUpdateWatchEntry }
