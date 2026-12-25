// Initial news weights. Every input component is normalized to [0, 1] before
// weighting; these are easy-to-tune starting values, not trained parameters.
export const NEWS_RECOMMENDATION_CONFIG = Object.freeze({
  weights: Object.freeze({
    categoryAffinity: 0.24,
    tagAffinity: 0.20,
    trending: 0.20,
    popularity: 0.16,
    recency: 0.20,
  }),
  categoryRailWeights: Object.freeze({ categoryAffinity: 0.40, tagAffinity: 0.15, engagement: 0.30, recency: 0.15 }),
  affinityHalfLifeDays: 30,
  publicationHalfLifeDays: 14,
  maxPerCategory: 3,
  candidatePoolSize: 600,
  candidateSourceSize: 200,
  maxPageSize: 50,
  cacheTtlSeconds: 300,
})

export default NEWS_RECOMMENDATION_CONFIG
