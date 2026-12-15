// Recommendation scoring (Milestone 2 — Phase 3).
//
// Scores a Phase 2 candidate pool in memory — NO database access here. All
// component scorers are pure, deterministic functions; each component is
// normalized to 0..1 and combined through configurable weights:
//
//   FinalScore = wCategory·Category + wTag·Tags + wPopularity·Popularity
//              + wRecency·Recency + [watch-next] wContext·Context
//              − wNegative·Negative
//
// Component definitions:
//   Category   — the candidate's category affinity (0 when category unknown)
//   Tags       — affinity-weighted tag overlap with the user's interests
//   Popularity — pool-relative log-normalized views/likes/comments blend,
//                scaled by a like-ratio quality factor (0..1)
//   Recency    — candidate freshness: 0.5^(ageDays / recencyHalfLifeDays)
//   Context    — watch-next only: current-video category match + tag overlap
//   Negative   — 0..1 penalty (dislikes), strong enough to sink a candidate
//
// Watch behavior is NOT an additive component: ratio/completion/watchedAt
// feed the affinity maps exactly once (see affinityService.js). The
// breakdown carries the engagement evidence per candidate for audit only.
//
// The "cold start" case is implicit: with an empty affinity profile every
// personalized component is 0 and the ranking falls back to
// Popularity + Recency (+ Context for watch-next) — no special-casing.

import { scoringConfig } from './scoringConfig.js'

export const clamp01 = (value) => Math.min(1, Math.max(0, value))

// ---------------------------------------------------------------------------
// Category affinity
// ---------------------------------------------------------------------------

/**
 * Category component: normalized affinity of the candidate's category.
 * Unknown category (missing in the profile) scores 0 — never a guess.
 */
export const scoreCategory = (candidate, { normalizedCategories }) => {
	const categoryIds = (candidate.categoryIds || []).map(String)
	if (!categoryIds.length) return 0
	return clamp01(categoryIds.reduce((sum, id) => sum + (normalizedCategories.get(id) ?? 0), 0) / categoryIds.length)
}

// ---------------------------------------------------------------------------
// Tag similarity
// ---------------------------------------------------------------------------

/**
 * Tag component: affinity-weighted, count-normalized overlap between the
 * candidate's tags and the user's tag affinity.
 *
 *   TagScore = Σ affinity(tag) for tags the candidate has  /  #candidateTags
 *
 * The denominator is the CANDIDATE's own tag count (not the user's): a video
 * with 3 user-preferred tags out of 3 total scores 1.0, while a video with
 * the same 3 shared tags out of 20 scores 0.15 — raw shared-tag counting is
 * therefore impossible. Tags the user has never watched contribute 0. An
 * untagged candidate scores 0.
 */
export const scoreTags = (candidate, { normalizedTags }) => {
	const tagIds = (candidate.tagIds || []).map(String)
	if (tagIds.length === 0) return 0
	let affinitySum = 0
	for (const tagId of tagIds) {
		affinitySum += normalizedTags.get(tagId) ?? 0
	}
	return clamp01(affinitySum / tagIds.length)
}

// ---------------------------------------------------------------------------
// Popularity
// ---------------------------------------------------------------------------

/**
 * Pool-relative, log-scaled single-counter normalization:
 *
 *   norm(counter) = log1p(counter) / log1p(max(counter) over the pool)
 *
 * log1p compresses incompatible raw magnitudes (500k views vs 3 comments)
 * into comparable curves while preserving order; dividing by the POOL MAX
 * maps the whole pool onto 0..1 with zero hardcoded thresholds. The pool max
 * is computed ONCE for the whole candidate set and passed in (no per-candidate
 * scans, no DB access). Empty pool / max 0 → 0 for everyone.
 */
export const normalizeCounter = (counter, poolMax) => {
	const c = Math.max(0, Number(counter) || 0)
	const max = Math.max(0, Number(poolMax) || 0)
	if (max <= 0 || c <= 0) return 0
	return clamp01(Math.log1p(c) / Math.log1p(max))
}

/**
 * The pool-wide popularity maxima needed by scorePopularity. Compute once
 * per scoring run and reuse for every candidate (O(C) total).
 */
export const computePopularityMaxima = (candidates) => {
	const maxima = { views: 0, likes: 0, comments: 0 }
	for (const candidate of candidates) {
		const stats = candidate.stats || {}
		maxima.views = Math.max(maxima.views, Number(stats.viewsCount) || 0)
		maxima.likes = Math.max(maxima.likes, Number(stats.likesCount) || 0)
		maxima.comments = Math.max(maxima.comments, Number(stats.commentsCount) || 0)
	}
	return maxima
}

/**
 * Popularity component (0..1):
 *
 *   Popularity = Quality · ( wViews·normViews + wLikes·normLikes
 *                          + wComments·normComments ) / (wViews+wLikes+wComments)
 *
 *   Quality = qualityFloor + (1 − qualityFloor) · likeRatio
 *   likeRatio = likes / (likes + dislikes)   (no votes → 1, neutral)
 *
 * Views/likes/comments are blended (sub-weights re-normalized to sum to 1
 * internally) so no single counter dominates; the like-ratio Quality factor
 * then multiplies the blend, floored at `popularityQualityFloor` — a heavily
 * disliked video keeps at most 1 − floor of its popularity, and a video with
 * no votes keeps all of it (neutral). Config: scoringConfig.popularity.
 */
export const scorePopularity = (candidate, { popularityMaxima, config }) => {
	const stats = candidate.stats || {}
	const { viewsWeight, likesWeight, commentsWeight, qualityFloor } = config.popularity
	const weightSum = viewsWeight + likesWeight + commentsWeight

	const normViews = normalizeCounter(stats.viewsCount, popularityMaxima.views)
	const normLikes = normalizeCounter(stats.likesCount, popularityMaxima.likes)
	const normComments = normalizeCounter(stats.commentsCount, popularityMaxima.comments)

	let blend = 0
	if (weightSum > 0) {
		blend = (viewsWeight * normViews + likesWeight * normLikes + commentsWeight * normComments) / weightSum
	}

	const likes = Math.max(0, Number(stats.likesCount) || 0)
	const dislikes = Math.max(0, Number(stats.dislikesCount) || 0)
	const likeRatio = likes + dislikes > 0 ? likes / (likes + dislikes) : 1
	const quality = qualityFloor + (1 - qualityFloor) * likeRatio

	return clamp01(blend * quality)
}

// ---------------------------------------------------------------------------
// Recency
// ---------------------------------------------------------------------------

/**
 * Candidate freshness (0..1): exponential decay on Video.createdAt —
 *   RecencyScore = 0.5^(ageDays / recencyHalfLifeDays)
 * Newest video in the pool → 1; one half-life old → 0.5. This is VIDEO age
 * and is completely independent of the watchedAt decay inside the affinity
 * profile (user-interest freshness). Invalid/missing createdAt → 0.
 */
export const scoreRecency = (candidate, { now, config }) => {
	if (!(candidate.createdAt instanceof Date) || Number.isNaN(candidate.createdAt.getTime())) return 0
	const ageDays = Math.max(0, (now.getTime() - candidate.createdAt.getTime()) / 86400000)
	return clamp01(Math.pow(0.5, ageDays / config.recency.halfLifeDays))
}

// ---------------------------------------------------------------------------
// Watch-next context
// ---------------------------------------------------------------------------

// 50/50 split between category match and tag overlap inside the context
// component. Module-internal algorithm tuning (like Phase 2's pool sizes),
// not a deployment knob.
export const CONTEXT_CATEGORY_SHARE = 0.5

/**
 * Contextual relevance between the CURRENT video and a candidate (watch-next
 * only; 0 when there is no current video, i.e. home):
 *
 *   Context = CONTEXT_CATEGORY_SHARE · sameCategory
 *           + (1 − CONTEXT_CATEGORY_SHARE) · (#sharedTags / #candidateTags)
 *
 * Sharing nothing scores 0; identical category + full tag coverage scores 1.
 */
export const scoreContext = (candidate, { currentVideo }) => {
	if (!currentVideo) return 0
	const currentTagIds = new Set((currentVideo.tagIds || []).map(String))
	const candidateTagIds = (candidate.tagIds || []).map(String)

	const sameCategory =
		(candidate.categoryIds || []).some((id) => (currentVideo.categoryIds || []).map(String).includes(String(id)))
			? 1
			: 0

	let sharedTags = 0
	for (const tagId of candidateTagIds) {
		if (currentTagIds.has(tagId)) sharedTags += 1
	}
	const tagOverlap = candidateTagIds.length > 0 ? sharedTags / candidateTagIds.length : 0

	return clamp01(CONTEXT_CATEGORY_SHARE * sameCategory + (1 - CONTEXT_CATEGORY_SHARE) * tagOverlap)
}

// ---------------------------------------------------------------------------
// Negative preference
// ---------------------------------------------------------------------------

/**
 * Negative-preference penalty (0..1) for the FINAL weighted formula. Defensive
 * only: Phase 2 already excludes recently disliked videos from the candidate
 * pool, and rankResults hard-filters any negativeVideoIds it is handed, so in
 * the wired pipeline this scorer never sees a disliked candidate. It exists
 * so a downstream caller passing raw candidates cannot let a popular video
 * survive an explicit dislike.
 *
 *   penalty = 1.0  disliked (explicit Interaction)
 *           = 0.7  candidate carries negativeInteraction
 *           = 0.5  candidate carries skipped
 *           = 0    otherwise
 *
 * The dislike step is absolute: with the default wNegative = 1 and the
 * positive part capped at 1, a disliked candidate can only ever score 0 —
 * no popularity can cancel an explicit dislike.
 */
export const scoreNegative = (candidate, { negativeVideoIds }) => {
	if (negativeVideoIds && negativeVideoIds.size > 0 && negativeVideoIds.has(String(candidate.videoId))) return 1
	if (candidate.negativeInteraction) return 0.7
	if (candidate.skipped) return 0.5
	return 0
}

// ---------------------------------------------------------------------------
// Final weighted score
// ---------------------------------------------------------------------------

/**
 * Deterministic final score for one candidate. Pure: same inputs → same
 * number. The negative penalty SUBTRACTS after the positive part is weighted,
 * and the total is floored at 0 (a disliked candidate scores exactly 0 —
 * never negative, but always below every unpenalized candidate).
 */
export const computeFinalScore = (breakdown, weights) => {
	const positive =
		weights.category * breakdown.category +
		weights.tag * breakdown.tags +
		weights.popularity * breakdown.popularity +
		weights.recency * breakdown.recency +
		weights.context * breakdown.context
	return Math.max(0, positive - weights.negative * breakdown.negative)
}

const round4 = (value) => {
	const r = Math.round(value * 10000) / 10000
	return r === 0 ? 0 : r
}

/**
 * Engagement evidence for the breakdown's watchBehavior field: the average
 * engagement of the user's watches that BACK the affinity this candidate
 * matched (0 when the candidate matches nothing in the profile or there is
 * no profile at all). Informational — NOT a scored component (see the
 * anti-double-counting contract at the top of this file).
 */
export const watchBehaviorEvidence = (candidate, profile) => {
	if (!profile || !profile.hasSignal) return 0
	const matchesCategory = (candidate.categoryIds || []).some((id) => profile.categories.has(String(id)))
	const matchesTag = (candidate.tagIds || []).some((tagId) => profile.tags.has(String(tagId)))
	return matchesCategory || matchesTag ? clamp01(profile.avgEngagement) : 0
}

/**
 * Full audit breakdown for one candidate. Deterministic.
 */
export const buildScoreBreakdown = (candidate, context) => {
	const { normalizedCategories, normalizedTags, popularityMaxima, negativeVideoIds, now, config, currentVideo, profile } =
		context
	return {
		category: round4(scoreCategory(candidate, { normalizedCategories })),
		tags: round4(scoreTags(candidate, { normalizedTags })),
		watchBehavior: round4(watchBehaviorEvidence(candidate, profile)),
		popularity: round4(scorePopularity(candidate, { popularityMaxima, config })),
		recency: round4(scoreRecency(candidate, { now, config })),
		context: round4(scoreContext(candidate, { currentVideo })),
		negative: round4(scoreNegative(candidate, { negativeVideoIds })),
	}
}

const scoringService = {
	clamp01,
	scoreCategory,
	scoreTags,
	normalizeCounter,
	computePopularityMaxima,
	scorePopularity,
	scoreRecency,
	scoreContext,
	scoreNegative,
	computeFinalScore,
	watchBehaviorEvidence,
	buildScoreBreakdown,
}

export default scoringService


