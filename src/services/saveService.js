import { deleteSave, findSave, listSavedVideosForUser, upsertSave } from '../repositories/saveRepository.js'
import { isValidId } from '../utils/id.js'

export const setVideoSaveState = async ({ userId, videoId, saved }) => {
  if (!userId || !videoId || !isValidId(userId) || !isValidId(videoId)) throw new Error('Invalid userId or videoId')
  if (saved) return { saved: true, data: await upsertSave({ userId, videoId }) }
  await deleteSave(userId, videoId)
  return { saved: false }
}

export const getVideoSaveState = async ({ userId, videoId }) => {
  if (!userId || !videoId || !isValidId(userId) || !isValidId(videoId)) return false
  return Boolean(await findSave(userId, videoId))
}

export const getSavedVideosForUser = async ({ userId, page, limit }) => {
  if (!userId || !isValidId(userId)) return { videos: [], totalItems: 0 }
  const result = await listSavedVideosForUser({ userId, page: Math.max(1, Number(page) || 1), limit: Math.max(1, Number(limit) || 48) })
  const videos = result.videos.map((video) => {
    const { uploader, ...rest } = video
    return { ...rest, uploaderId: uploader || null }
  })
  return { videos, totalItems: result.totalItems }
}
