// Recommendation candidate generation (Milestone 2 — Phase 2).
//
// Answers ONE question for the future scoring phase: given a user and a
// recommendation surface, which EXISTING videos are plausible candidates?
// This layer intentionally does NOT score, rank, normalize or cache anything
// — it only gathers a bounded, deduplicated candidate pool with provenance
// (which source produced each candidate).
//
// Architecture (bounded queries only — no catalog loads, no populate-all):
//
//   WatchHistory (recent, meaningful watches)
//        ↓
//   watched Videos → categoryIds / tagIds (user's relevant categories/tags)
//        ↓
//   ┌─────────────────────┬──────────────────────┬────────────────────┐
//   │ category candidates │ tag candidates       │ popular candidates │
//   │ (same category)     │ (shared tags)        │ (+ recent on cold  │
//   │                     │                      │  start / guests)   │
//   └─────────────────────┴──────────────────────┴────────────────────┘
//        ↓ merge (identity = video _id) + dedupe + cap
//   candidate set [{ videoId, sources: [...] }] + metadata
//
// Deliberately NOT here: affinity/similarity scoring (next phase), Redis
// caching (recommendationCache.js is wired in at the serving layer later),
// HTTP endpoints, workers.
//
// Candidate limits are MODULE CONSTANTS, not env vars: env.js holds
// deployment/infrastructure knobs (ports, Redis TTL, worker concurrency),
// while the existing feed services hardcode their own paging/limit defaults.
// Per-source pool sizes are algorithm-internal tuning, so they live here;
// the overall candidate count stays controllable via the `limit` argument.

import { isValidId } from '../../utils/id.js'
import { listVideosByIds, listPublishedVideoCandidates } from '../../repositories/videoRepository.js'
import { listWatchHistory } from '../../repositories/watchHistoryRepository.js'
import { listInteractionVideos } from '../../repositories/interactionRepository.js'
import { FEED_SURFACES } from './recommendationCache.js'

// Only published videos are visible to public feeds and recommendations.
export const PUBLIC_VIDEO_STATUSES = Object.freeze(['published'])

// How many recent watch-history entries drive interest extraction AND the
// already-watched exclusion. Bounded on purpose: a heavy watcher's entire
// history must never leak into queries, and only RECENT watched videos are
// excluded — older watched videos stay recommendation-eligible.
const INTEREST_WATCHED_LIMIT = 30

// A watch is "meaningful" (drives interests) when the user completed the
// video, or watched at least half of it, or — when the duration is missing/0
// — watched at least this many seconds. Partial one-second blips never
// define a user's interests.
const MIN_WATCH_COMPLETION_RATIO = 0.5
const MIN_WATCH_PROGRESS_SECONDS = 30

// Interest breadth: the top-N watched categories and top-M watched tags that
// candidate queries are built from. Keeps $in lists small and focused.
const TOP_CATEGORY_LIMIT = 5
const TOP_TAG_LIMIT = 15

// Recent disliked videos excluded from every candidate source. Bounded so
// the exclusion list stays finite (older dislikes age out of the exclusion
// window and may re-enter candidates).
const DISLIKED_EXCLUSION_LIMIT = 200

// Per-source candidate pool sizes (capped by the caller's `limit`).
const CATEGORY_CANDIDATE_LIMIT = 30
const TAG_CANDIDATE_LIMIT = 30
const POPULAR_CANDIDATE_LIMIT = 30
const RECENT_CANDIDATE_LIMIT = 15

// Overall pool: default and hard ceiling for the `limit` argument.
export const DEFAULT_CANDIDATE_LIMIT = 60
export const MAX_CANDIDATE_LIMIT = 120

const asValidLegacyIdString = (value) => {
	if (value === null || value === undefined || value === '') return null
	const str = typeof value === 'string' ? value : String(value)
	return isValidId(str) ? str : null
}

const isMeaningfulWatch = (entry) => {
	if (entry.completed) return true
	const progress = Number(entry.progress) || 0
	const duration = Number(entry.duration) || 0
	if (duration > 0) return progress / duration >= MIN_WATCH_COMPLETION_RATIO
	return progress >= MIN_WATCH_PROGRESS_SECONDS
}

// Deterministic top-N of a Map<id, count>: count DESC, then id ASC so the
// same history always produces the same interest lists.
const topEntries = (countsMap, max) =>
	[...countsMap.entries()]
		.sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
		.slice(0, max)
		.map(([id]) => id)

/**
 * Derives the user's relevant categories/tags from recent watch history.
 *
 * WatchHistory → watched Videos (public only) → categoryIds / tagIds →
 * frequency-ranked interest lists. This is signal IDENTIFICATION only —
 * no affinity weights or scores are computed here (scoring phase).
 *
 * @returns {{ watchedVideoIds: string[], meaningfulVideoIds: string[],
 *   categoryIds: string[], tagIds: string[] }}
 */
const extractUserInterests = async (userId) => {
	const recentWatches = await listWatchHistory({ userId, limit: INTEREST_WATCHED_LIMIT, order: 'recent' })

	const watchedVideoIds = recentWatches.map((entry) => String(entry.videoId))
	const meaningfulVideoIds = recentWatches
		.filter(isMeaningfulWatch)
		.map((entry) => String(entry.videoId))

	if (meaningfulVideoIds.length === 0) {
		return { watchedVideoIds, meaningfulVideoIds, categoryIds: [], tagIds: [] }
	}

	// Batched $in lookup (no N+1), bounded by INTEREST_WATCHED_LIMIT. Public
	// videos only: a watched draft/processing/failed video must not define
	// interests.
	const watchedVideos = await listVideosByIds(meaningfulVideoIds, { publishedOnly: true })

	const categoryCounts = new Map()
	const tagCounts = new Map()
	for (const video of watchedVideos) {
		for (const category of (video.categoryIds || [])) {
		const categoryId = String(category?._id || category)
			categoryCounts.set(categoryId, (categoryCounts.get(categoryId) || 0) + 1)
		}
		for (const tagId of video.tagIds || []) {
			const tagIdStr = String(tagId?._id || tagId)
			tagCounts.set(tagIdStr, (tagCounts.get(tagIdStr) || 0) + 1)
		}
	}

	return {
		watchedVideoIds,
		meaningfulVideoIds,
		categoryIds: topEntries(categoryCounts, TOP_CATEGORY_LIMIT),
		tagIds: topEntries(tagCounts, TOP_TAG_LIMIT),
	}
}

/**
 * Recent videos the user explicitly disliked. These are removed from every
 * candidate source (a disliked video is a negative signal, never a
 * recommendation). Bounded to the most recent dislikes.
 */
const getDislikedVideoIds = async (userId) => {
	const result = await listInteractionVideos({ userId, interaction: 'disliked', page: 1, limit: DISLIKED_EXCLUSION_LIMIT })
	return result.videoIds.map(String)
}

// ---------------------------------------------------------------------------
// Candidate sources
// ---------------------------------------------------------------------------

/**
 * Category source: public videos in the user's recently watched categories.
 *
 * Supported by the Video { categoryIds: 1 } multikey index plus the in-memory
 * filter/limit — the same pattern the
 * existing relatedVideoService uses for its same-category lookup, but
 * BOUNDED here.
 */
const getCategoryCandidates = async ({ categoryIds, excludeIds, limit }) => {
	if (categoryIds.length === 0) return []
	const docs = await listPublishedVideoCandidates({ categoryIds, excludedIds: excludeIds, order: 'popular', limit })
	return docs.map((doc) => ({ videoId: String(doc._id), sources: ['category'] }))
}

/**
 * Tag source: public videos sharing at least one of the user's relevant
 * tags. The new multikey Video { tagIds: 1 } index resolves the
 * tagIds $in predicate through the index instead of a collection scan.
 */
const getTagCandidates = async ({ tagIds, excludeIds, limit }) => {
	if (tagIds.length === 0) return []
	const docs = await listPublishedVideoCandidates({ tagIds, excludedIds: excludeIds, order: 'popular', limit })
	return docs.map((doc) => ({ videoId: String(doc._id), sources: ['tag'] }))
}

/**
 * Popularity source: generic pool of public videos ordered by
 * stats.viewsCount DESC, createdAt DESC (the ordering mostViewedFeedService
 * already uses). Served directly by the new compound index
 * { status: 1, 'stats.viewsCount': -1, createdAt: -1 } — no in-memory sort.
 * This is a plausible POOL only; the real popularity score is computed in
 * the scoring phase.
 */
const getPopularCandidates = async ({ excludeIds, limit }) => {
	if (limit <= 0) return []
	const docs = await listPublishedVideoCandidates({ excludedIds: excludeIds, order: 'popular', limit })
	return docs.map((doc) => ({ videoId: String(doc._id), sources: ['popular'] }))
}

/**
 * Recency source: newest public videos. Cold-start complement to popularity
 * (brand-new videos have zero views and would rank below the entire catalog
 * in a views-ordered pool). Served by the { status: 1, ... } prefix of the
 * new compound index plus an in-memory top-N sort over the fetched page.
 */
const getRecentCandidates = async ({ excludeIds, limit }) => {
	if (limit <= 0) return []
	const docs = await listPublishedVideoCandidates({ excludedIds: excludeIds, order: 'newest', limit })
	return docs.map((doc) => ({ videoId: String(doc._id), sources: ['recent'] }))
}

// ---------------------------------------------------------------------------
// Exclusions
// ---------------------------------------------------------------------------

/**
 * Builds the $nin exclusion list shared by every candidate source:
 *   - non-public videos: never queried in the first place (status filter);
 *   - the current video (watch-next): the user is already watching it;
 *   - already-watched videos: RECENT watches only (bounded by
 *     INTEREST_WATCHED_LIMIT). Older watched videos stay eligible — the
 *     recommendation surface remains free to re-surface them later;
 *   - recently disliked videos: explicit negative signal.
 */
const buildExclusionIds = ({ currentVideoId, interests, dislikedVideoIds }) => {
	const excludeIds = new Set()
	if (currentVideoId) excludeIds.add(currentVideoId)
	for (const videoId of interests.watchedVideoIds) excludeIds.add(videoId)
	for (const videoId of dislikedVideoIds) excludeIds.add(videoId)
	return [...excludeIds]
}

// ---------------------------------------------------------------------------
// Merging
// ---------------------------------------------------------------------------

/**
 * Merges candidate lists from all sources. Identity = video _id (string);
 * provenance (sources) is unioned per video, first-seen order preserved.
 * No scores are attached — ranking is the next phase's responsibility.
 */
const mergeCandidateLists = (candidateLists) => {
	const merged = new Map()
	for (const list of candidateLists) {
		for (const candidate of list) {
			const existing = merged.get(candidate.videoId)
			if (existing) {
				for (const source of candidate.sources) {
					if (!existing.sources.includes(source)) existing.sources.push(source)
				}
			} else {
				merged.set(candidate.videoId, { videoId: candidate.videoId, sources: [...candidate.sources] })
			}
		}
	}
	return [...merged.values()]
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Generates the bounded, deduplicated recommendation candidate pool for a
 * user (or guest) on a given surface.
 *
 * @param {object} params
 * @param {string|null} params.userId - Authenticated user id; null/undefined
 *   or an invalid id means guest (generic popular/recent pool, WatchHistory
 *   is never queried).
 * @param {string} [params.surface] - 'home' | 'watch-next' (default 'home').
 * @param {string|null} [params.currentVideoId] - Video the user is currently
 *   watching; always excluded for watch-next.
 * @param {number} [params.limit] - Max candidates returned (capped at
 *   MAX_CANDIDATE_LIMIT).
 */
export const generateCandidates = async ({
	userId = null,
	surface = 'home',
	currentVideoId = null,
	limit = DEFAULT_CANDIDATE_LIMIT,
} = {}) => {
	// Surface validation reuses Phase 1's surface registry (single source of
	// truth for valid recommendation surfaces; FEED_SURFACES is a frozen
	// name→value map, so its values are the valid surface strings).
	const validSurfaces = Object.values(FEED_SURFACES)
	const normalizedSurface = validSurfaces.includes(surface) ? surface : FEED_SURFACES.HOME

	const requestedLimit = Math.max(1, Number(limit) || DEFAULT_CANDIDATE_LIMIT)
	const resolvedLimit = Math.min(requestedLimit, MAX_CANDIDATE_LIMIT)

	const validUserId = asValidLegacyIdString(userId)
	const validCurrentVideoId = asValidLegacyIdString(currentVideoId)
	const isGuest = !validUserId

	// Guest / cold start: generic popular + recent pool. WatchHistory and
	// Interaction are NEVER queried with a missing/invalid user id.
	if (isGuest) {
		const popular = await getPopularCandidates({
			excludeIds: validCurrentVideoId ? [validCurrentVideoId] : [],
			limit: resolvedLimit,
		})
		const merged = mergeCandidateLists([popular])
		const recent = await getRecentCandidates({
			excludeIds: [...(validCurrentVideoId ? [validCurrentVideoId] : []), ...merged.map((candidate) => candidate.videoId)],
			limit: RECENT_CANDIDATE_LIMIT,
		})
		const candidates = mergeCandidateLists([merged, recent]).slice(0, resolvedLimit)

		return {
			candidates,
			metadata: {
				surface: normalizedSurface,
				isGuest: true,
				hasUserSignal: false,
				interests: { categoryIds: [], tagIds: [] },
				candidateSources: countCandidatesBySource(candidates),
			},
		}
	}

	// Authenticated: derive interests from watch history, then fan out to the
	// category / tag / popularity sources.
	const [interests, dislikedVideoIds] = await Promise.all([
		extractUserInterests(validUserId),
		getDislikedVideoIds(validUserId),
	])

	const excludeIds = buildExclusionIds({
		currentVideoId: validCurrentVideoId,
		interests,
		dislikedVideoIds,
	})

	const hasUserSignal = interests.categoryIds.length > 0 || interests.tagIds.length > 0

	// Category + tag fans run in parallel; each is bounded by its own limit.
	const [categoryCandidates, tagCandidates] = await Promise.all([
		getCategoryCandidates({ categoryIds: interests.categoryIds, excludeIds, limit: CATEGORY_CANDIDATE_LIMIT }),
		getTagCandidates({ tagIds: interests.tagIds, excludeIds, limit: TAG_CANDIDATE_LIMIT }),
	])

	const merged = mergeCandidateLists([categoryCandidates, tagCandidates])

	// Fallback: fill the pool up to the requested size from the generic
	// popularity pool. If personalized candidates already cover it, no extra
	// query runs at all.
	const popularQuota = resolvedLimit - merged.length
	const popularCandidates =
		merged.length < resolvedLimit
			? await getPopularCandidates({
					excludeIds: [...excludeIds, ...merged.map((candidate) => candidate.videoId)],
					limit: popularQuota,
				})
			: []

	let candidates = mergeCandidateLists([merged, popularCandidates])

	// Weak-signal top-up: a user whose history exists but yields no usable
	// interests (or too few personalized candidates) also receives the
	// newest public videos so cold-start surfaces stay fresh.
	const recentQuota = Math.min(RECENT_CANDIDATE_LIMIT, resolvedLimit - candidates.length)
	if (!hasUserSignal && recentQuota > 0) {
		const recentCandidates = await getRecentCandidates({
			excludeIds: [...excludeIds, ...candidates.map((candidate) => candidate.videoId)],
			limit: recentQuota,
		})
		candidates = mergeCandidateLists([candidates, recentCandidates])
	}

	candidates = candidates.slice(0, resolvedLimit)

	return {
		candidates,
		metadata: {
			surface: normalizedSurface,
			isGuest: false,
			hasUserSignal,
			interests: {
				categoryIds: interests.categoryIds,
				tagIds: interests.tagIds,
			},
			candidateSources: countCandidatesBySource(candidates),
		},
	}
}

/**
 * Per-source candidate counts for the returned set (a candidate with several
 * sources counts once per source).
 */
const countCandidatesBySource = (candidates) => {
	const counts = {}
	for (const candidate of candidates) {
		for (const source of candidate.sources) {
			counts[source] = (counts[source] || 0) + 1
		}
	}
	return counts
}

const candidateService = {
	generateCandidates,
	PUBLIC_VIDEO_STATUSES,
	DEFAULT_CANDIDATE_LIMIT,
	MAX_CANDIDATE_LIMIT,
}

export default candidateService
