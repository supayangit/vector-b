import { listCategories as listPgCategories, getCategoryById as getPgCategoryById, getCategoryBySlug as getPgCategoryBySlug } from '../repositories/categoryRepository.js'
import { getTagBySlug as getPgTagBySlug } from '../repositories/tagRepository.js'
import { listPublishedVideos } from '../repositories/videoRepository.js'
import { transformVideoToSchema } from './video/videoService.js'
import { isValidId } from '../utils/id.js'

export const resolveCategoryId = async (categoryInput) => {
  if (!categoryInput || categoryInput === 'all') return null
  if (isValidId(categoryInput)) return categoryInput
  const category = await getPgCategoryBySlug(String(categoryInput).toLowerCase())
  return category ? String(category._id) : null
}

export const resolveTagId = async (tagInput) => {
  if (!tagInput) return null
  if (isValidId(tagInput)) return tagInput
  const tag = await getPgTagBySlug(String(tagInput).toLowerCase())
  return tag ? String(tag._id) : null
}

const normalizeCategory = (category, includeTags = false) => {
  if (!category) return null
  const tagIds = Array.isArray(category.tagIds) ? category.tagIds.map((tag) => String(tag?._id || tag)) : []
  const normalized = {
    id: String(category._id || category.id), name: category.name, slug: category.slug,
    thumbnail: category.thumbnailUrl || '', tagIds, usageCount: category.usageCount ?? 0,
    isActive: category.isActive !== false, createdAt: category.createdAt, updatedAt: category.updatedAt,
  }
  if (includeTags) normalized.tags = (category.tagIds || []).filter((tag) => tag && typeof tag === 'object').map((tag) => ({
    id: String(tag._id || tag.id), name: tag.name, slug: tag.slug,
    usageCount: tag.usageCount ?? 0, isActive: tag.isActive !== false,
    createdAt: tag.createdAt, updatedAt: tag.updatedAt,
  }))
  return normalized
}

export const getAllCategories = async () => (await listPgCategories({ activeOnly: false, order: 'created', limit: 500 })).map((category) => normalizeCategory(category))
export const getCategoryById = async (id, options = {}) => normalizeCategory(await getPgCategoryById(id), options.includeTags)
export const getCategoryByIdOrSlug = async (input, options = {}) => isValidId(input)
  ? getCategoryById(input, options)
  : getCategoryBySlug(input, options)
export const getCategoryBySlug = async (slug, options = {}) => normalizeCategory(await getPgCategoryBySlug(slug), options.includeTags)

export const getCategoryVideos = async ({ categoryInput, page = 1, limit = 20, skip, search, tag }) => {
  const categoryId = await resolveCategoryId(categoryInput)
  if (!categoryId) return { videos: [], totalItems: 0 }
  let tagId
  if (tag) {
    tagId = await resolveTagId(tag)
    if (!tagId) return { videos: [], totalItems: 0 }
  }
  const result = await listPublishedVideos({ page, limit, skip, categoryId, tagId, search, order: 'newest' })
  return { videos: result.videos.map(transformVideoToSchema), totalItems: result.total }
}
