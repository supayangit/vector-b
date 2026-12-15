import { listAdminVideos as listPgVideos } from '../../../repositories/videoRepository.js'
import { getPaginationMetadata } from '../../../utils/pagination.js'
import { isValidId } from '../../../utils/id.js'

const asAdminShape = (video) => {
  const { tagIds, categoryIds, uploader, ...rest } = video
  return { ...rest, categories: categoryIds || [], uploader: uploader || null, tags: tagIds || [] }
}

export const listAdminVideos = async ({ page = 1, limit = 15, search = '', status = '', category = '', month = '', isFeatured = '' } = {}) => {
  const safePage = Math.max(1, Number(page) || 1)
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 15))
  const normalizedCategory = String(category).trim()
  const result = await listPgVideos({
    page: safePage, limit: safeLimit, search, status, month, isFeatured,
    categoryId: isValidId(normalizedCategory) ? normalizedCategory : undefined,
    categorySlug: normalizedCategory && !isValidId(normalizedCategory) ? normalizedCategory.toLowerCase() : undefined,
  })
  return { videos: result.videos.map(asAdminShape), pagination: getPaginationMetadata(safePage, safeLimit, result.total) }
}
