import { listPublishedVideos } from '../../repositories/videoRepository.js'
import { resolveCategoryId } from '../categoryService.js'
import { transformVideoToSchema } from './videoService.js'

export const getHomeFeedVideos = async ({ page, limit, skip, category, search }) => {
  const categoryId = category && category !== 'all' ? await resolveCategoryId(category) : null
  const result = await listPublishedVideos({ page, limit, skip, categoryId, search, order: 'newest' })
  return { videos: result.videos.map(transformVideoToSchema), totalItems: result.total }
}
