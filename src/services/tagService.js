import { listTags, getTagById as getPgTagById, getTagBySlug as getPgTagBySlug } from '../repositories/tagRepository.js'
import { listPublishedVideos } from '../repositories/videoRepository.js'
import { isValidId } from '../utils/id.js'
import mockTags from '../mock/tags.js'

const normalizeTag = (tag) => {
  if (!tag) return null
  return {
    id: String(tag._id || tag.id), name: tag.name, slug: tag.slug,
    categoryIds: Array.isArray(tag.categoryIds) ? tag.categoryIds.map((category) => String(category?._id || category)) : [],
    usageCount: tag.usageCount ?? 0, isActive: tag.isActive !== false,
    createdAt: tag.createdAt, updatedAt: tag.updatedAt,
  }
}

export const getAllTags = async () => {
  try {
    const tags = await listTags({ limit: 500, order: 'name' })
    if (tags.length) return tags.map(normalizeTag)
  } catch { /* retain the existing mock fallback */ }
  return mockTags.map((tag) => ({ id: String(tag.id), name: tag.name, slug: tag.slug, categoryIds: (tag.categoryIds || []).map(String), usageCount: tag.usageCount || 0 }))
}

export const getTagById = async (id) => {
  if (!isValidId(id)) {
    const numeric = Number(id)
    const mock = mockTags.find((tag) => tag.id === numeric)
    return mock ? normalizeTag(mock) : null
  }
  return normalizeTag(await getPgTagById(id))
}

export const getTagBySlug = async (slug) => {
  if (!slug) return null
  const tag = await getPgTagBySlug(String(slug).toLowerCase())
  if (tag) return normalizeTag(tag)
  const mock = mockTags.find((item) => item.slug === slug)
  return mock ? normalizeTag(mock) : null
}

export const resolveTagId = async (tagInput) => {
  if (!tagInput) return null
  if (isValidId(tagInput)) return tagInput
  const tag = await getPgTagBySlug(String(tagInput).toLowerCase())
  return tag ? String(tag._id) : null
}

export const getTagVideos = async ({ tagInput, page = 1, limit = 20, skip, search }) => {
  try {
    const tagId = await resolveTagId(tagInput)
    if (tagId) {
      const result = await listPublishedVideos({ page, limit, skip, tagId, search, order: 'newest' })
      return { videos: result.videos.map((video) => ({
        id: video._id, slug: video.slug, title: video.title, description: video.description,
        thumbnail: video.thumbnailUrl || video.generatedThumbnails?.[0]?.url || video.generatedThumbnails?.[0] || '',
        media: { hlsMasterUrl: video.hlsMasterUrl || '', duration: video.duration || 0 },
        category: video.categoryIds?.[0] ? { id: video.categoryIds[0]._id, name: video.categoryIds[0].name, slug: video.categoryIds[0].slug } : null,
        uploader: video.uploader ? { id: video.uploader._id, name: video.uploader.name, image: video.uploader.image } : null,
        status: video.status, isFeatured: video.isFeatured || false, uploadDate: video.createdAt,
      })), totalItems: result.total }
    }
  } catch (error) {
    console.warn('[tagService] PostgreSQL path failed, falling back to mock videos', error.message)
  }
  try {
    const mockTag = mockTags.find((item) => item.slug === String(tagInput))
    if (!mockTag) return { videos: [], totalItems: 0 }
    const mockVideos = (await import('../mock/videos.js')).default || []
    const filtered = mockVideos.filter((video) => {
      if ((video.status || 'published') !== 'published') return false
      if (Array.isArray(video.tagIds) && video.tagIds.includes(mockTag.id)) return true
      const haystack = `${video.title} ${video.description} ${video.category?.slug || ''} ${video.category || ''}`.toLowerCase()
      return haystack.includes(mockTag.slug.toLowerCase())
    })
    const start = skip ?? (Math.max(1, Number(page) || 1) - 1) * limit
    const pageItems = filtered.slice(start, start + limit).map((video) => ({
      id: video.id || video._id || String(video.id), slug: video.slug || video.title?.toLowerCase().replace(/\s+/g, '-'),
      title: video.title, description: video.description, thumbnail: video.thumbnail || video.thumbnailUrl || '',
      media: { hlsMasterUrl: video.videoUrl || '', duration: video.duration || 0 },
      category: video.category && typeof video.category === 'object' ? { id: video.category.categoryId || '', name: video.category.name || '', slug: video.category.slug || '' } : null,
      uploader: video.creator ? { id: video.creator.id, name: video.creator.name, image: video.creator.avatar } : null,
      status: video.status || 'published', isFeatured: video.isFeatured || false, uploadDate: video.createdAt || null,
    }))
    return { videos: pageItems, totalItems: filtered.length }
  } catch (error) {
    console.error('[tagService] Mock fallback failed', error.message)
    return { videos: [], totalItems: 0 }
  }
}

export const getRelatedTagsBySlug = async (slug, maxItems = 17) => {
  if (!slug) return []
  const mainTag = await getTagBySlug(slug)
  if (!mainTag) return []
  const all = await getAllTags()
  const currentCategories = mainTag.categoryIds || []
  const scored = all.filter((tag) => String(tag.id) !== String(mainTag.id)).map((tag) => {
    const otherCategories = tag.categoryIds || []
    return { tag, score: currentCategories.filter((categoryId) => otherCategories.includes(categoryId)).length }
  }).sort((left, right) => right.score - left.score)
  let related = scored.filter(({ score }) => score > 0).map(({ tag }) => tag)
  if (related.length < maxItems) {
    const mainSlug = mainTag.slug || ''
    const extras = all.filter((tag) => {
      const slugMatches = (tag.slug || '').includes(mainSlug) || mainSlug.includes(tag.slug || '')
      return String(tag.id) !== String(mainTag.id) && !related.some((item) => String(item.id) === String(tag.id)) && slugMatches
    })
    related = related.concat(extras)
  }
  if (related.length < maxItems) related = related.concat(all.filter((tag) => String(tag.id) !== String(mainTag.id) && !related.some((item) => String(item.id) === String(tag.id))))
  return related.slice(0, maxItems).map((tag) => ({ id: tag.id, name: tag.name, slug: tag.slug, usageCount: tag.usageCount || 0 }))
}
