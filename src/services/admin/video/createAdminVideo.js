import { createVideo } from '../../../repositories/videoRepository.js'
import { normalizeCategoryIds, normalizeTagIds } from './utils.js'

export const createAdminVideo = async (payload = {}, uploaderId) => {
  const status = payload.status || 'published'
  const videoData = {
    title: payload.title || '', slug: payload.slug || '', description: payload.description || '',
    categoryIds: normalizeCategoryIds(payload.categoryIds), tagIds: normalizeTagIds(payload.tagIds), uploaderId,
    hlsMasterUrl: payload.videoUrl || payload.hlsMasterUrl || '', thumbnailUrl: payload.thumbnail || payload.thumbnailUrl || '',
    status, isFeatured: payload.isFeatured === true || payload.isFeatured === 'true', processingProgress: 0,
    rawFileUrl: '', generatedThumbnails: [], duration: 0, resolutionsAvailable: [],
    stats: { viewsCount: 0, likesCount: 0, dislikesCount: 0, commentsCount: 0 },
  }
  if (status === 'published' && videoData.categoryIds.length === 0) throw Object.assign(new Error('At least one category is required to publish a video'), { statusCode: 400 })
  const video = await createVideo(videoData)
  if (!video) return null
  const { tagIds, categoryIds, uploader, ...rest } = video
  return { ...rest, categories: categoryIds || [], uploader: uploader || null, tags: tagIds || [] }
}
