// Recommendation scoring configuration (Milestone 2 — Phase 3).
//
// Single source of truth for the scoring engine's tunables. Everything is
// loaded from config/env.js (clamped at load time), validated here, and
// exposed as one frozen object — the scoring functions never read env vars
// directly, so tests can inject an explicit config.
//
// WEIGHT MODEL
// ------------
// Every component score is normalized to 0..1 before weighting, so each
// weight equals that component's MAXIMUM possible contribution to the final
// score:
//
//   FinalScore = wCategory·Category + wTag·Tags + wPopularity·Popularity
//              + wRecency·Recency + [watch-next] wContext·Context
//              − wNegative·Negative
//
// The five positive weights are re-normalized when their sum exceeds 1 (with
// a one-time warning) so the final score can never exceed 1 regardless of
// operator configuration. A sum below 1 is left as configured (the score then
// simply lives on a smaller scale — ranking order is unaffected).
//
// These are deterministic-heuristic TUNING parameters, not empirically
// validated ML weights.

import {
	RECOMMENDATION_WEIGHT_CATEGORY,
	RECOMMENDATION_WEIGHT_TAG,
	RECOMMENDATION_WEIGHT_POPULARITY,
	RECOMMENDATION_WEIGHT_RECENCY,
	RECOMMENDATION_WEIGHT_CONTEXT,
	RECOMMENDATION_WEIGHT_NEGATIVE,
	RECOMMENDATION_RECENCY_HALF_LIFE_DAYS,
	RECOMMENDATION_AFFINITY_HALF_LIFE_DAYS,
	RECOMMENDATION_AFFINITY_MAX_WATCHED,
	RECOMMENDATION_POPULARITY_VIEWS_WEIGHT,
	RECOMMENDATION_POPULARITY_LIKES_WEIGHT,
	RECOMMENDATION_POPULARITY_COMMENTS_WEIGHT,
	RECOMMENDATION_MAX_PER_CATEGORY,
} from '../../config/env.js'

// Popularity quality factor floor: a video disliked by every viewer keeps
// at least this fraction of its normalized popularity score; a universally
// liked one keeps all of it. Module constant (algorithm-internal, like
// candidateService.js's pool sizes — not a deployment knob).
const POPULARITY_QUALITY_FLOOR = 0.5

/**
 * Scales the positive weights down proportionally when they sum above 1 so
 * FinalScore stays within [-wNegative, 1]. Deterministic and warned once.
 */
const normalizePositiveWeights = (weights) => {
	const positiveSum =
		weights.category + weights.tag + weights.popularity + weights.recency + weights.context
	if (positiveSum > 1) {
		const scale = 1 / positiveSum
		console.warn(
			`[rec-scoring] positive weights sum to ${positiveSum.toFixed(3)} (> 1) — re-normalizing to keep scores bounded`
		)
		return {
			...weights,
			category: weights.category * scale,
			tag: weights.tag * scale,
			popularity: weights.popularity * scale,
			recency: weights.recency * scale,
			context: weights.context * scale,
		}
	}
	return weights
}

const clamp01 = (value) => Math.min(1, Math.max(0, value))

/**
 * Builds the frozen scoring configuration from env-derived values. Exposed as
 * a factory (instead of a plain export) so tests can build isolated configs.
 *
 * @param {object} [overrides] - per-field overrides used by tests only.
 * @returns {Readonly<object>} frozen scoring configuration
 */
export const createScoringConfig = (overrides = {}) => {
	const rawWeights = {
		category: clamp01(overrides.weightCategory ?? RECOMMENDATION_WEIGHT_CATEGORY),
		tag: clamp01(overrides.weightTag ?? RECOMMENDATION_WEIGHT_TAG),
		popularity: clamp01(overrides.weightPopularity ?? RECOMMENDATION_WEIGHT_POPULARITY),
		recency: clamp01(overrides.weightRecency ?? RECOMMENDATION_WEIGHT_RECENCY),
		context: clamp01(overrides.weightContext ?? RECOMMENDATION_WEIGHT_CONTEXT),
		negative: clamp01(overrides.weightNegative ?? RECOMMENDATION_WEIGHT_NEGATIVE),
	}

	const popularity = {
		viewsWeight: clamp01(overrides.popularityViewsWeight ?? RECOMMENDATION_POPULARITY_VIEWS_WEIGHT),
		likesWeight: clamp01(overrides.popularityLikesWeight ?? RECOMMENDATION_POPULARITY_LIKES_WEIGHT),
		commentsWeight: clamp01(
			overrides.popularityCommentsWeight ?? RECOMMENDATION_POPULARITY_COMMENTS_WEIGHT
		),
		qualityFloor: clamp01(overrides.popularityQualityFloor ?? POPULARITY_QUALITY_FLOOR),
	}

	return Object.freeze({
		weights: Object.freeze(normalizePositiveWeights(rawWeights)),
		popularity: Object.freeze(popularity),
		recency: Object.freeze({
			halfLifeDays: Math.max(0.5, overrides.recencyHalfLifeDays ?? RECOMMENDATION_RECENCY_HALF_LIFE_DAYS),
		}),
		affinity: Object.freeze({
			halfLifeDays: Math.max(0.5, overrides.affinityHalfLifeDays ?? RECOMMENDATION_AFFINITY_HALF_LIFE_DAYS),
			maxWatched: Math.max(1, overrides.affinityMaxWatched ?? RECOMMENDATION_AFFINITY_MAX_WATCHED),
		}),
		diversity: Object.freeze({
			maxPerCategory: Math.max(1, overrides.maxPerCategory ?? RECOMMENDATION_MAX_PER_CATEGORY),
		}),
	})
}

// Process-wide default configuration (built once; weights may be scaled down
// here with a warning if the operator summed them above 1).
export const scoringConfig = createScoringConfig()

export default scoringConfig
