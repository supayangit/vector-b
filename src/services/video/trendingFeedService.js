import { listTrendingFeedCandidates } from '../../repositories/videoRepository.js'
import { resolveCategoryId } from '../categoryService.js'
import { transformVideoToSchema } from './videoService.js'

const getTrendingScore = (video) => {
  const views = video.stats?.viewsCount || 0
  const likes = video.stats?.likesCount || 0
  const comments = video.stats?.commentsCount || 0
  const recency = new Date(video.createdAt || 0).getTime() / 100000000
  return views * 0.65 + likes * 0.2 + comments * 10 + recency
}
const withUploader = (video) => ({ ...video, uploaderId: video.uploader || null })

export const getTrendingFeedVideos = async ({ page = 1, limit = 20, skip, category, search }) => {
  const categoryId = category && category !== 'all' ? await resolveCategoryId(category) : null
  const docs = await listTrendingFeedCandidates({ categoryId, search })
  const scored = docs.map((doc) => ({ doc, score: getTrendingScore(doc) })).sort((a, b) => b.score - a.score || String(a.doc._id).localeCompare(String(b.doc._id)))
  const offset = skip ?? (Math.max(1, Number(page) || 1) - 1) * Math.max(1, Number(limit) || 20)
  const size = Math.max(1, Number(limit) || 20)
  return { videos: scored.slice(offset, offset + size).map(({ doc }) => transformVideoToSchema(withUploader(doc))), totalItems: docs.length }
}
