import { deleteVideoWithDependents } from '../../../repositories/videoRepository.js'
import { withTransaction } from '../../../config/pg.js'

export const deleteAdminVideo = async (id) => {
  const removed = await withTransaction((client) => deleteVideoWithDependents(id, client))
  if (!removed) return null
  const { tagIds, categoryIds, uploader, ...rest } = removed.video
  return { ...rest, categories: categoryIds || [], uploader: uploader || null, tags: tagIds || [] }
}
