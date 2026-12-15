import { getVideoById } from '../../../repositories/videoRepository.js'

export const getAdminVideoById = async (id) => {
  const video = await getVideoById(id)
  if (!video) return null
  const { tagIds, categoryIds, uploader, ...rest } = video
  return { ...rest, categories: categoryIds || [], uploader: uploader || null, tags: tagIds || [] }
}
