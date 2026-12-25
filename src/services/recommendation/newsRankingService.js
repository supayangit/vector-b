import { NEWS_RECOMMENDATION_CONFIG as config } from './newsScoringConfig.js'

const clamp01 = (value) => Math.min(1, Math.max(0, value))
const finite = (value) => {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : 0
}

const decay = (timestamp, now, halfLifeDays) => {
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp)
  if (Number.isNaN(date.getTime())) return 0
  const ageDays = Math.max(0, (now.getTime() - date.getTime()) / 86400000)
  return Math.pow(0.5, ageDays / halfLifeDays)
}

// One liked or saved article contributes to each of its category/tag
// affinities, with older interactions gradually carrying less weight.
export const buildNewsAffinity = (interactions = [], now = new Date()) => {
  const categories = new Map()
  const tags = new Map()
  for (const interaction of interactions) {
    const weight = decay(interaction.occurredAt, now, config.affinityHalfLifeDays)
    if (weight <= 0) continue
    if (interaction.categorySlug) {
      categories.set(interaction.categorySlug, (categories.get(interaction.categorySlug) || 0) + weight)
    }
    for (const slug of new Set(Array.isArray(interaction.tagSlugs) ? interaction.tagSlugs : [])) {
      if (slug) tags.set(slug, (tags.get(slug) || 0) + weight)
    }
  }
  return { categories, tags, hasSignal: categories.size > 0 || tags.size > 0 }
}

const maxLogNormalize = (values) => {
  const logs = values.map((value) => Math.log1p(finite(value)))
  const maximum = Math.max(0, ...logs)
  return logs.map((value) => maximum > 0 ? value / maximum : 0)
}

const normalizedAffinity = (map) => {
  const maximum = Math.max(0, ...map.values())
  return (value) => maximum > 0 ? clamp01((map.get(value) || 0) / maximum) : 0
}

const scoreCandidates = (candidates, affinity, now) => {
  const trendingValues = candidates.map((item) =>
    finite(item.recentReadCount) + 2 * finite(item.recentShareCount) + 2 * finite(item.recentLikeCount)
  )
  const popularityValues = candidates.map((item) =>
    finite(item.readCount) + 3 * finite(item.shareCount) + 5 * finite(item.likeCount)
  )
  const trendingScores = maxLogNormalize(trendingValues)
  const popularityScores = maxLogNormalize(popularityValues)
  const categoryAffinity = normalizedAffinity(affinity.categories)
  const tagAffinity = normalizedAffinity(affinity.tags)
  const weights = config.weights

  return candidates.map((candidate, index) => {
    const category = candidate.categorySlug ? categoryAffinity(candidate.categorySlug) : 0
    const tags = [...new Set(Array.isArray(candidate.tagSlugs) ? candidate.tagSlugs : [])].filter(Boolean)
    const tag = tags.length ? tags.reduce((sum, slug) => sum + tagAffinity(slug), 0) / tags.length : 0
    const recency = decay(candidate.publishedAt, now, config.publicationHalfLifeDays)
    const score =
      weights.categoryAffinity * category +
      weights.tagAffinity * tag +
      weights.trending * trendingScores[index] +
      weights.popularity * popularityScores[index] +
      weights.recency * recency
    return { candidate, score }
  }).sort((a, b) =>
    b.score - a.score ||
    dateValue(b.candidate.publishedAt) - dateValue(a.candidate.publishedAt) ||
    String(b.candidate.id).localeCompare(String(a.candidate.id))
  )
}

const dateValue = (value) => {
  const parsed = value instanceof Date ? value.getTime() : new Date(value || 0).getTime()
  return Number.isFinite(parsed) ? parsed : 0
}

// Enforce category variety first, then backfill from deferred results when
// the eligible pool cannot fill the requested number of distinct categories.
export const rankNewsCandidates = (candidates = [], affinity = buildNewsAffinity(), {
  now = new Date(),
  limit = candidates.length,
  maxPerCategory = config.maxPerCategory,
} = {}) => {
  const unique = []
  const seenIds = new Set()
  for (const item of Array.isArray(candidates) ? candidates : []) {
    const id = String(item?.id || '')
    if (!id || seenIds.has(id) || item.status !== 'published' || String(item.verification || '').trim().toLowerCase() === 'fake') continue
    seenIds.add(id)
    unique.push(item)
  }

  const scored = scoreCandidates(unique, affinity, now)
  const counts = new Map()
  const preferred = []
  const deferred = []
  for (const item of scored) {
    const key = item.candidate.categorySlug || '__uncategorized__'
    const count = counts.get(key) || 0
    if (count < maxPerCategory) {
      preferred.push(item)
      counts.set(key, count + 1)
    } else {
      deferred.push(item)
    }
  }
  return [...preferred, ...deferred].slice(0, Math.max(0, limit)).map(({ candidate, score }) => ({ candidate, score }))
}

export const newsRankingInternals = { decay, maxLogNormalize, scoreCandidates }
