// Recommendation orchestrator (Milestone 2 — Phase 3).
//
// Wires the Phase 3 pipeline together — this is the module a later serving
// phase will call (NO HTTP here, NO Redis, NO new collections):
//
//   generateCandidates (Phase 2)   → candidate pool [{ videoId, sources }]
//        ↓  ONE batched hydration query (public videos only)
//   getUserAffinityProfile         → engagement-weighted, recency-decayed
//                                    category/tag affinity (guests: no DB)
//        ↓
//   scoreCandidatePool (pure)      → breakdowns + weighted final scores
//        ↓
//   rankScoredCandidates (pure)    → negative filter, dedupe, sort, diversity
//
// Database cost per call: 1 (candidates, when not supplied) + 1 (affinity
// history) + 1 (batched watched videos) + 1 (batched candidate hydration)
// + 1 (current video for watch-next context) — every query bounded, nothing
// per-candidate. Scoring itself is pure in-memory O(C log C).

import { isValidId } from '../../utils/id.js'
import { listVideosByIds, getVideoById } from '../../repositories/videoRepository.js'
import { generateCandidates, DEFAULT_CANDIDATE_LIMIT, MAX_CANDIDATE_LIMIT } from './candidateService.js'
import { getUserAffinityProfile, emptyAffinityProfile, normalizeAffinityMap } from './affinityService.js'
import {
	computePopularityMaxima,
	buildScoreBreakdown,
	computeFinalScore,
} from './scoringService.js'
import { rankScoredCandidates } from './rankingService.js'
import { scoringConfig } from './scoringConfig.js'

const asIdString = (value) => {
	if (value === null || value === undefined || value === '') return null
	const str = typeof value === 'string' ? value : String(value)
	return isValidId(str) ? str : null
}

/**
 * Hydrates a candidate pool with the video fields scoring needs — ONE
 * batched $in query for the whole pool (never per-candidate). Public videos
 * only; candidates whose video disappeared or went non-public are dropped
 * defensively here too.
 *
 * @returns {Map<string, object>} videoId → { categoryIds, tagIds, stats, createdAt }
 */
export const hydrateCandidateVideos = async (videoIds) => {
	const ids = [...new Set(videoIds.map(asIdString).filter(Boolean))]
	if (ids.length === 0) return new Map()
	const docs = await listVideosByIds(ids, { publishedOnly: true })
	const byId = new Map()
	for (const doc of docs) {
		byId.set(String(doc._id), {
			categoryIds: (doc.categoryIds || []).map((id) => String(id?._id || id)),
			tagIds: (doc.tagIds || []).map((id) => String(id?._id || id)),
			stats: doc.stats || {},
			createdAt: doc.createdAt instanceof Date ? doc.createdAt : null,
		})
	}
	return byId
}

/**
 * Pure scoring + ranking over a candidate pool — no database access. This is
 * the independently-testable core: Phase 2 candidates + hydrated video data
 * + affinity profile in, ranked results out.
 *
 * @param {Array<{videoId, sources}>} candidates - Phase 2 contract
 * @param {object} params
 * @param {Map<string, object>} params.videoById - hydration map (hydrateCandidateVideos)
 * @param {Readonly<object>} params.profile - affinity profile (affinityService)
 * @param {object} [params.currentVideo] - hydrated current video for watch-next
 * @param {string} [params.surface] - 'home' | 'watch-next'
 * @param {string[]|Set<string>} [params.negativeVideoIds] - hard-filtered ids
 * @param {number|null} [params.limit] - max ranked results
 * @param {Date} [params.now]
 * @param {object} [params.config] - scoring config override (tests)
 */
export const scoreCandidatePool = (
	candidates,
	{
		videoById = new Map(),
		profile = emptyAffinityProfile(),
		currentVideo = null,
		surface = 'home',
		negativeVideoIds = null,
		limit = null,
		now = new Date(),
		config = scoringConfig,
	} = {}
) => {
	const normalizedCategories = normalizeAffinityMap(profile.categories)
	const normalizedTags = normalizeAffinityMap(profile.tags)
	// Context applies ONLY on the watch-next surface (scoreContext already
	// returns 0 without a current video; the surface gate keeps home honest
	// even if a caller hands us both).
	const contextVideo = surface === 'watch-next' ? currentVideo : null

	const hydrated = candidates.map((candidate) => {
		const video = videoById.get(String(candidate.videoId))
		return video ? { ...candidate, ...video } : null
	}).filter(Boolean)

	const popularityMaxima = computePopularityMaxima(hydrated)

	const scored = hydrated.map((candidate) => {
		const breakdown = buildScoreBreakdown(candidate, {
			normalizedCategories,
			normalizedTags,
			popularityMaxima,
			negativeVideoIds: negativeVideoIds instanceof Set ? negativeVideoIds : new Set(negativeVideoIds || []),
			now,
			config,
			currentVideo: contextVideo,
			profile,
		})
		return {
			videoId: candidate.videoId,
			sources: [...candidate.sources],
			categoryIds: candidate.categoryIds,
			tagIds: candidate.tagIds,
			stats: candidate.stats,
			createdAt: candidate.createdAt,
			breakdown,
			score: Math.round(computeFinalScore(breakdown, config.weights) * 10000) / 10000,
		}
	})

	return rankScoredCandidates(scored, {
		negativeVideoIds,
		limit,
		maxPerCategory: config.diversity.maxPerCategory,
	})
}

/**
 * Full Phase 3 pipeline entry point (database-connected). Runs candidate
 * generation (unless a pre-computed Phase 2 result is supplied), builds the
 * affinity profile, hydrates the pool, scores and ranks.
 *
 * @param {object} params
 * @param {string|null} [params.userId] - authenticated user id (null → guest)
 * @param {string} [params.surface] - 'home' | 'watch-next'
 * @param {string|null} [params.currentVideoId] - current video for watch-next
 * @param {number} [params.limit] - max ranked results (also the candidate
 *   pool size; capped at MAX_CANDIDATE_LIMIT)
 * @param {object|null} [params.candidatesResult] - pre-computed Phase 2
 *   generateCandidates() output (skips that call entirely)
 * @param {string[]|Set<string>} [params.negativeVideoIds] - defensive hard
 *   filter; NOT re-queried here (Phase 2 already excludes dislikes — this is
 *   for callers that hold fresher negative signals)
 * @param {Date} [params.now] - clock injection for tests
 * @param {object} [params.config] - scoring config override for tests
 * @returns {Promise<{results: Array<object>, metadata: object}>}
 */
export const getRecommendations = async ({
	userId = null,
	surface = 'home',
	currentVideoId = null,
	limit = DEFAULT_CANDIDATE_LIMIT,
	candidatesResult = null,
	negativeVideoIds = null,
	now = new Date(),
	config = scoringConfig,
} = {}) => {
	const resolvedLimit = Math.min(Math.max(1, Number(limit) || DEFAULT_CANDIDATE_LIMIT), MAX_CANDIDATE_LIMIT)

	const phase2 =
		candidatesResult ?? (await generateCandidates({ userId, surface, currentVideoId, limit: resolvedLimit }))

	// Affinity profile: getUserAffinityProfile returns the empty in-memory
	// profile for guests/invalid ids WITHOUT touching the database.
	const profile = await getUserAffinityProfile(userId, { now, config })

	// ONE batched hydration query for the whole candidate pool.
	const videoById = await hydrateCandidateVideos(phase2.candidates.map((candidate) => candidate.videoId))

	// Watch-next context: the current video's category/tags — one bounded
	// single-id lookup per call (never per candidate).
	let currentVideo = null
	const validCurrentId = asIdString(currentVideoId)
	if (surface === 'watch-next' && validCurrentId) {
		const doc = await getVideoById(validCurrentId)
		if (doc) {
			currentVideo = {
				_id: String(doc._id),
				categoryIds: (doc.categoryIds || []).map((id) => String(id?._id || id)),
				tagIds: (doc.tagIds || []).map((id) => String(id?._id || id)),
			}
		}
	}

	const results = scoreCandidatePool(phase2.candidates, {
		videoById,
		profile,
		currentVideo,
		surface: phase2.metadata.surface,
		negativeVideoIds,
		limit: resolvedLimit,
		now,
		config,
	})

	return {
		results,
		metadata: {
			...phase2.metadata,
			profile: {
				hasSignal: profile.hasSignal,
				watchCount: profile.watchCount,
				avgEngagement: profile.avgEngagement,
				categoryCount: profile.categories.size,
				tagCount: profile.tags.size,
			},
			scoring: {
				weights: config.weights,
				recencyHalfLifeDays: config.recency.halfLifeDays,
				affinityHalfLifeDays: config.affinity.halfLifeDays,
				maxPerCategory: config.diversity.maxPerCategory,
			},
			candidateCount: phase2.candidates.length,
			resultCount: results.length,
		},
	}
}

const recommendService = { getRecommendations, scoreCandidatePool, hydrateCandidateVideos }

export default recommendService


