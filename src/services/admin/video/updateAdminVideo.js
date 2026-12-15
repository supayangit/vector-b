import { getVideoById, updateVideoFields, replaceVideoCategories, replaceVideoTags } from '../../../repositories/videoRepository.js'
import { normalizeCategoryIds, normalizeTagIds } from './utils.js'
import { withTransaction } from '../../../config/pg.js'

const ADMIN_VIDEO_UPDATABLE_FIELDS = ['title', 'slug', 'description', 'categoryIds', 'tagIds', 'hlsMasterUrl', 'thumbnailUrl', 'status', 'isFeatured', 'isPremium']

const sanitizeAdminVideoUpdate = (changes = {}) => {
  const data = {}
  if (changes.videoUrl && !changes.hlsMasterUrl) data.hlsMasterUrl = changes.videoUrl
  if (changes.thumbnail && !changes.thumbnailUrl) data.thumbnailUrl = changes.thumbnail
  if (changes.tags && !changes.tagIds) data.tagIds = normalizeTagIds(changes.tags)
  if (changes.tagIds !== undefined) data.tagIds = normalizeTagIds(changes.tagIds)
  if (changes.categoryIds !== undefined) data.categoryIds = normalizeCategoryIds(changes.categoryIds)
  if (['generated', 'composite', 'custom'].includes(changes.thumbnailKind)) data.thumbnailKind = changes.thumbnailKind
  for (const key of ADMIN_VIDEO_UPDATABLE_FIELDS) {
    if (changes[key] === undefined) continue
    if (key === 'tagIds' && (changes[key] === '' || changes[key] === null)) continue
    data[key] = changes[key]
  }
  return data
}

const adminShape = (video) => {
  if (!video) return null
  const { tagIds, categoryIds, uploader, ...rest } = video
  return { ...rest, categories: categoryIds || [], uploader: uploader || null, tags: tagIds || [] }
}

export const updateAdminVideo = async (id, changes = {}) => {
  const updateData = sanitizeAdminVideoUpdate(changes)
  return withTransaction(async (client) => {
    const existing = await getVideoById(id, client)
    if (!existing) return null
    const nextCategories = updateData.categoryIds ?? normalizeCategoryIds(existing.categoryIds)
    const resultingStatus = updateData.status ?? existing.status
    if (resultingStatus === 'published' && nextCategories.length === 0) throw Object.assign(new Error('At least one category is required to publish a video'), { statusCode: 400 })
    const fields = Object.fromEntries(Object.entries(updateData).filter(([key]) => key !== 'categoryIds' && key !== 'tagIds'))
    if (Object.keys(fields).length) await updateVideoFields(id, fields, client)
    if (updateData.categoryIds !== undefined) await replaceVideoCategories(id, updateData.categoryIds, client)
    if (updateData.tagIds !== undefined) await replaceVideoTags(id, updateData.tagIds, client)
    return adminShape(await getVideoById(id, client))
  })
}
