import { listCategories } from '../../repositories/categoryRepository.js'
import {
  listNewsPreferenceInteractions,
  listNewsRecommendationCandidates,
} from '../../repositories/newsRecommendationRepository.js'
import {
  buildUserFeedKey,
  FEED_SURFACES,
  getJSONWithStatus,
  RECOMMENDATION_CACHE_VERSION,
  setJSON,
} from './recommendationCache.js'
import { buildNewsAffinity } from './newsRankingService.js'
import { buildNewsRecommendationCacheSubject } from './newsRecommendationServingService.js'
import { NEWS_RECOMMENDATION_CONFIG as config } from './newsScoringConfig.js'

export const DEFAULT_NEWS_CATEGORY_RAIL_LIMIT = 18
export const MAX_NEWS_CATEGORY_RAIL_LIMIT = 18

const toId = (category) => String(category?._id || category?.id || '')
const toRailCategory = (category) => ({
  id: toId(category),
  name: category.name,
  slug: category.slug,
  thumbnail: category.thumbnailUrl || '',
  tagIds: Array.isArray(category.tagIds) ? category.tagIds.map((tag) => String(tag?._id || tag)) : [],
  usageCount: category.usageCount ?? 0,
  isActive: category.isActive !== false,
  createdAt: category.createdAt,
  updatedAt: category.updatedAt,
})

const normalized = (value, maximum) => maximum > 0 ? Math.log1p(Math.max(0, value)) / maximum : 0

export const rankNewsCategories = (categories, candidates, affinity, now = new Date()) => {
  const maxTagAffinity = Math.max(0, ...affinity.tags.values())
  const activity = new Map()
  for (const quote of candidates) {
    if (!quote.categorySlug) continue
    const current = activity.get(quote.categorySlug) || { engagement: 0, recency: 0, tagAffinity: 0, articleCount: 0 }
    current.engagement +=
      Number(quote.recentReadCount || 0) + 2 * Number(quote.recentShareCount || 0) + 2 * Number(quote.recentLikeCount || 0)
    const publishedAt = new Date(quote.publishedAt || 0).getTime()
    current.recency += Number.isFinite(publishedAt)
      ? 1 / (1 + Math.max(0, (now.getTime() - publishedAt) / 86400000))
      : 0
    const tags = [...new Set(Array.isArray(quote.tagSlugs) ? quote.tagSlugs : [])].filter(Boolean)
    current.tagAffinity += tags.length && maxTagAffinity
      ? tags.reduce((sum, slug) => sum + (affinity.tags.get(slug) || 0) / maxTagAffinity, 0) / tags.length
      : 0
    current.articleCount += 1
    activity.set(quote.categorySlug, current)
  }

  const maxEngagement = Math.max(0, ...[...activity.values()].map((entry) => Math.log1p(entry.engagement)))
  const maxRecency = Math.max(0, ...[...activity.values()].map((entry) => entry.recency))
  const maxAffinity = Math.max(0, ...affinity.categories.values())
  const weights = config.categoryRailWeights

  return [...categories].sort((a, b) => {
    const aActivity = activity.get(a.slug) || { engagement: 0, recency: 0, tagAffinity: 0, articleCount: 0 }
    const bActivity = activity.get(b.slug) || { engagement: 0, recency: 0, tagAffinity: 0, articleCount: 0 }
    const aScore =
      weights.categoryAffinity * (maxAffinity ? (affinity.categories.get(a.slug) || 0) / maxAffinity : 0) +
      weights.tagAffinity * (aActivity.articleCount ? aActivity.tagAffinity / aActivity.articleCount : 0) +
      weights.engagement * normalized(aActivity.engagement, maxEngagement) +
      weights.recency * (maxRecency ? aActivity.recency / maxRecency : 0)
    const bScore =
      weights.categoryAffinity * (maxAffinity ? (affinity.categories.get(b.slug) || 0) / maxAffinity : 0) +
      weights.tagAffinity * (bActivity.articleCount ? bActivity.tagAffinity / bActivity.articleCount : 0) +
      weights.engagement * normalized(bActivity.engagement, maxEngagement) +
      weights.recency * (maxRecency ? bActivity.recency / maxRecency : 0)
    return bScore - aScore ||
      Number(b.usageCount || 0) - Number(a.usageCount || 0) ||
      String(a.slug || '').localeCompare(String(b.slug || ''))
  })
}

const isPayload = (value) => value &&
  value.v === RECOMMENDATION_CACHE_VERSION &&
  Array.isArray(value.categoryIds) &&
  value.categoryIds.every((id) => typeof id === 'string')

export const getNewsCategoryRail = async ({
  userId = null,
  anonymousId = null,
  limit = DEFAULT_NEWS_CATEGORY_RAIL_LIMIT,
} = {}) => {
  const requested = Math.max(1, Math.min(Number(limit) || DEFAULT_NEWS_CATEGORY_RAIL_LIMIT, MAX_NEWS_CATEGORY_RAIL_LIMIT))
  const key = buildUserFeedKey(
    buildNewsRecommendationCacheSubject({ userId, anonymousId }),
    FEED_SURFACES.NEWS_CATEGORIES
  )
  const cached = await getJSONWithStatus(key)
  const activeCategories = (await listCategories({ activeOnly: true, order: 'rail', limit: 500 })).categories
  const activeById = new Map(activeCategories.map((category) => [toId(category), category]))

  if (cached.status === 'HIT' && isPayload(cached.value)) {
    const categoryIds = cached.value.categoryIds.filter((id) => activeById.has(id))
    const used = new Set(categoryIds)
    const fallback = activeCategories
      .filter((category) => !used.has(toId(category)))
      .sort((a, b) => Number(b.usageCount || 0) - Number(a.usageCount || 0) || String(a.slug).localeCompare(String(b.slug)))
    return {
      categories: [...categoryIds.map((id) => activeById.get(id)), ...fallback].slice(0, requested).map(toRailCategory),
      metadata: { requested, cacheState: 'HIT', personalized: Boolean(cached.value.personalized) },
    }
  }

  const interactions = userId || anonymousId
    ? await listNewsPreferenceInteractions({ userId, anonymousId })
    : []
  const affinity = buildNewsAffinity(interactions)
  const candidates = await listNewsRecommendationCandidates({
    categorySlugs: [...affinity.categories.keys()],
    tagSlugs: [...affinity.tags.keys()],
    candidateSourceSize: config.candidateSourceSize,
    candidatePoolSize: config.candidatePoolSize,
  })
  const ranked = rankNewsCategories(activeCategories, candidates, affinity)
  const personalized = affinity.hasSignal
  const stored = await setJSON(key, {
    v: RECOMMENDATION_CACHE_VERSION,
    categoryIds: ranked.map(toId),
    personalized,
    generatedAt: new Date().toISOString(),
  }, { ttlSeconds: config.cacheTtlSeconds })

  return {
    categories: ranked.slice(0, requested).map(toRailCategory),
    metadata: {
      requested,
      cacheState: 'MISS',
      personalized,
      redisDegraded: cached.status === 'UNAVAILABLE' || !stored,
    },
  }
}

export const newsCategoryRailInternals = { isPayload, toRailCategory }
