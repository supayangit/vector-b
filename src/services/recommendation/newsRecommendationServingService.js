import { createHash } from 'node:crypto'
import { getPublicRecommendedQuotesByIds } from '../../repositories/quoteRepository.js'
import {
  listNewsPreferenceInteractions,
  listNewsRecommendationCandidates,
} from '../../repositories/newsRecommendationRepository.js'
import { serializeQuote } from '../quoteService.js'
import {
  buildUserFeedKey,
  FEED_SURFACES,
  getJSONWithStatus,
  RECOMMENDATION_CACHE_VERSION,
  setJSON,
} from './recommendationCache.js'
import { buildNewsAffinity, rankNewsCandidates } from './newsRankingService.js'
import { NEWS_RECOMMENDATION_CONFIG as config } from './newsScoringConfig.js'

export const DEFAULT_NEWS_RECOMMENDATION_LIMIT = 12

export const buildNewsRecommendationCacheSubject = ({ userId, anonymousId }) => {
  // Hash identities so guest UUIDs and account IDs never appear in Redis keys.
  const identity = `${userId ? `user:${userId}` : 'guest'}\u0000${anonymousId || ''}`
  return `news_${createHash('sha256').update(identity).digest('hex')}`
}

const isNewsPayload = (value) => value &&
  value.v === RECOMMENDATION_CACHE_VERSION &&
  Array.isArray(value.quoteIds) &&
  value.quoteIds.every((id) => typeof id === 'string')

const hydrateInRankOrder = async (ids) => {
  if (!ids.length) return []
  const quotes = await getPublicRecommendedQuotesByIds(ids)
  const byId = new Map(quotes.map((quote) => [String(quote.id), quote]))
  return ids.flatMap((id) => {
    const quote = byId.get(String(id))
    return quote ? [serializeQuote(quote)] : []
  })
}

export const getNewsRecommendationFeed = async ({
  userId = null,
  anonymousId = null,
  page = 1,
  limit = DEFAULT_NEWS_RECOMMENDATION_LIMIT,
  now = new Date(),
} = {}) => {
  const requestedLimit = Math.max(1, Math.min(Number(limit) || DEFAULT_NEWS_RECOMMENDATION_LIMIT, config.maxPageSize))
  const requestedPage = Math.max(1, Number(page) || 1)
  const key = buildUserFeedKey(buildNewsRecommendationCacheSubject({ userId, anonymousId }), FEED_SURFACES.NEWS)
  const cached = await getJSONWithStatus(key)
  let quoteIds
  let cacheState = cached.status
  let redisDegraded = cached.status === 'UNAVAILABLE'

  if (cached.status === 'HIT' && isNewsPayload(cached.value)) {
    quoteIds = cached.value.quoteIds
  } else {
    const interactions = userId || anonymousId
      ? await listNewsPreferenceInteractions({ userId, anonymousId })
      : []
    const affinity = buildNewsAffinity(interactions, now)
    const candidates = await listNewsRecommendationCandidates({
      categorySlugs: [...affinity.categories.keys()],
      tagSlugs: [...affinity.tags.keys()],
      candidateSourceSize: config.candidateSourceSize,
      candidatePoolSize: config.candidatePoolSize,
    })
    quoteIds = rankNewsCandidates(candidates.map((candidate) => ({
      ...candidate,
      id: String(candidate.id),
      status: 'published',
      verification: null,
    })), affinity, { now, limit: config.candidatePoolSize }).map(({ candidate }) => candidate.id)

    const stored = await setJSON(key, {
      v: RECOMMENDATION_CACHE_VERSION,
      quoteIds,
      generatedAt: now.toISOString(),
    }, { ttlSeconds: config.cacheTtlSeconds })
    redisDegraded ||= !stored
    cacheState = 'MISS'
  }

  const totalItems = quoteIds.length
  const totalPages = Math.ceil(totalItems / requestedLimit)
  const offset = (requestedPage - 1) * requestedLimit
  const pageIds = quoteIds.slice(offset, offset + requestedLimit)
  const quotes = await hydrateInRankOrder(pageIds)

  return {
    quotes,
    pagination: {
      page: requestedPage,
      limit: requestedLimit,
      totalItems,
      totalPages,
      hasPrevPage: requestedPage > 1,
      hasNextPage: requestedPage < totalPages,
    },
    metadata: { cacheState, redisDegraded, personalized: Boolean(userId || anonymousId) },
  }
}

export const newsRecommendationServingInternals = {
  cacheSubjectFor: buildNewsRecommendationCacheSubject,
  isNewsPayload,
  hydrateInRankOrder,
}
