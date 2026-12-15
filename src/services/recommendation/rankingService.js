// Recommendation ranking, deduplication & diversity (Milestone 2 — Phase 3).
//
// Consumes the scored candidate entries produced by scoringService and
// produces the final ordered result:
//
//   scored candidates
//     → negative hard-filter  (disliked ids can NEVER surface)
//     → defensive dedup       (one videoId → one result, in-memory)
//     → stable sort           (score DESC, videoId ASC as the deterministic
//                              tie-breaker)
//     → diversity pass        (per-category cap, deterministic backfill)
//     → ranked results [{ videoId, score, breakdown, sources }]
//
// Pure, in-memory, O(C log C) — no database access and no N+1 patterns.

import { scoringConfig } from './scoringConfig.js'

const round4 = (value) => {
	const r = Math.round(value * 10000) / 10000
	return r === 0 ? 0 : r
}

/**
 * Defensive deduplication by videoId (first occurrence wins). Phase 2's
 * mergeCandidateLists already guarantees uniqueness, but the ranking layer
 * must not TRUST that — re-deriving it here is a cheap O(C) no-op when the
 * input is already unique.
 */
export const dedupeById = (entries) => {
	const seen = new Map()
	for (const entry of entries) {
		if (!seen.has(String(entry.videoId))) seen.set(String(entry.videoId), entry)
	}
	return [...seen.values()]
}

/**
 * Stable deterministic sort: score DESC, then videoId ASC. The id
 * tie-breaker guarantees that equal-scoring candidates always rank in the
 * same order (required by the determinism contract — Array.prototype.sort
 * alone would leave equal-score order input-dependent).
 */
export const sortRanked = (entries) =>
	[...entries].sort((a, b) => {
		if (b.score !== a.score) return b.score - a.score
		return String(a.videoId).localeCompare(String(b.videoId))
	})

/**
 * Diversity pass: a per-category sliding cap over the pre-sorted list.
 *
 * Mechanism — walk the ranked list once, keeping counts per category:
 *   - a candidate whose category still has capacity is appended to the
 *     results immediately;
 *   - one over the cap is parked in `deferred` (never dropped);
 *   - after the walk, deferred entries are appended in ranked order ONLY if
 *     the results are below the requested limit — relevance-preserving:
 *     diversity shapes a full feed but never shrinks it.
 *
 * Candidates with an unknown category count against the virtual `__none__`
 * bucket, so very large untagged pools stay diversified too. With the cap
 * disabled (limit ≥ result size or maxPerCategory large) this is a no-op.
 * Deterministic: same input → same output.
 */
export const applyDiversity = (rankedEntries, { limit, maxPerCategory }) => {
	if (limit === null || limit === undefined || limit === Infinity) {
		limit = rankedEntries.length
	}
	if (rankedEntries.length <= limit) return rankedEntries

	const results = []
	const deferred = []
	const counts = new Map()
	for (const entry of rankedEntries) {
		const bucket = entry.categoryIds?.[0] ? String(entry.categoryIds[0]) : '__none__'
		const count = counts.get(bucket) || 0
		if (count < maxPerCategory) {
			counts.set(bucket, count + 1)
			results.push(entry)
		} else {
			deferred.push(entry)
		}
	}
	if (results.length < limit && deferred.length > 0) {
		results.push(...deferred.slice(0, limit - results.length))
	}
	return results.slice(0, limit)
}

/**
 * Ranks scored candidate entries.
 *
 * @param {Array<object>} scoredEntries - output of scoreCandidates:
 *   [{ videoId, sources, categoryIds, tagIds, stats, createdAt, breakdown, score }]
 * @param {object} [options]
 * @param {string[]|Set<string>} [options.negativeVideoIds] - ids that must
 *   never surface (e.g. disliked). Hard-filtered BEFORE anything else.
 * @param {number|null} [options.limit] - max results (default: all).
 * @param {number} [options.maxPerCategory] - diversity cap per category.
 * @returns {Array<object>} ranked results
 *   [{ videoId, score, breakdown, sources, categoryIds }]
 */
export const rankScoredCandidates = (scoredEntries, options = {}) => {
	const { negativeVideoIds, limit = null, maxPerCategory = scoringConfig.diversity.maxPerCategory } = options
	const negativeSet =
		negativeVideoIds instanceof Set ? negativeVideoIds : new Set((negativeVideoIds || []).map(String))

	let entries = scoredEntries
	if (negativeSet.size > 0) {
		entries = entries.filter((entry) => !negativeSet.has(String(entry.videoId)))
	}

	entries = dedupeById(entries)
	entries = sortRanked(entries)
	return applyDiversity(entries, { limit, maxPerCategory })
}

const rankingService = { dedupeById, sortRanked, applyDiversity, rankScoredCandidates }

export default rankingService

