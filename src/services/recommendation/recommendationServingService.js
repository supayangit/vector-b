// Recommendation serving layer (Milestone 2 — Phase 4).
//
// Connects the Phase 2/3 engine (candidateService → recommendService) to the
// Phase 1 Redis cache for HTTP serving. Responsibilities are ONLY:
//
//   cache GET → HIT:  hydrate cached ranked IDs against CURRENT public
//                     videos and return them (stale-video protection: a
//                     cached ID whose video became non-public/deleted is
//                     silently dropped — a cached recommendation can never
//                     surface a draft/processing/failed/archived video);
//   cache MISS:       run the full generate → score → rank pipeline
//                     (Phases 2/3), cache the ranked IDs (Option A payload:
//                     compact, versionable, no documents, no user data),
//                     hydrate and return.
//
// Deliberately NOT here: candidate/scoring/ranking logic (imported from
// recommendService.js), key construction (buildUserFeedKey), TTL policy
// (setJSON defaults to RECOMMENDATION_CACHE_TTL_SECONDS), video
// transformation (transformVideoToSchema). Guests skip the cache entirely:
// the Phase 1 key builder is user-keyed by design, so a shared guest key
// would risk cross-user leakage (spec §19) — guests are generated fresh.

import { isValidId } from '../../utils/id.js'
import { listVideosByIds } from '../../repositories/videoRepository.js'
import { transformVideoToSchema } from '../video/videoService.js'
import {
	buildUserFeedKey,
	getJSONWithStatus,
	setJSON,
	RECOMMENDATION_CACHE_VERSION,
	FEED_SURFACES,
} from './recommendationCache.js'
import { getRecommendations } from './recommendService.js'
import { MAX_CANDIDATE_LIMIT, DEFAULT_CANDIDATE_LIMIT } from './candidateService.js'

export const DEFAULT_RECOMMENDATION_LIMIT = 20

// Cache payload: Option A — ranked video IDs only (no documents, no scores,
// no user data). Versioned so an old shape is treated as a miss after an
// upgrade instead of being misinterpreted.
const isValidFeedPayload = (payload) =>
	Boolean(payload) &&
	payload.v === RECOMMENDATION_CACHE_VERSION &&
	Array.isArray(payload.videoIds) &&
	payload.videoIds.every((id) => typeof id === 'string')

/**
 * Hydrates ranked video IDs into VideoCard-shaped objects using ONE batched
 * query, preserving the given rank order and returning only CURRENTLY public
 * videos (stale cached IDs are dropped, never surfaced).
 */
const hydrateRankedVideos = async (videoIds) => {
	// Guard against malformed cached IDs — one bad string must never crash a
	// cache HIT; it is simply dropped.
	const validIds = videoIds.filter(
		(id) => isValidId(id)
	)
	if (validIds.length === 0) return []
	const docs = await listVideosByIds(validIds, { publishedOnly: true })
	const docById = new Map(docs.map((doc) => [String(doc._id), doc]))
	return validIds.flatMap((id) => {
		const doc = docById.get(id)
		return doc ? [transformVideoToSchema({ ...doc, uploaderId: doc.uploader || null })] : []
	})
}

/**
 * Serves a recommendation feed for the API layer.
 *
 * @param {object} params
 * @param {string|null} params.userId - authenticated user id; null → guest
 * @param {string} [params.surface] - FEED_SURFACES value ('home'|'watch-next')
 * @param {string|null} [params.currentVideoId] - watch-next context video
 * @param {number} [params.limit] - max results (clamped to MAX_CANDIDATE_LIMIT)
 * @returns {Promise<{videos: Array<object>, metadata: object}>}
 */
export const getRecommendationFeed = async ({
	userId = null,
	surface = FEED_SURFACES.HOME,
	currentVideoId = null,
	limit = DEFAULT_RECOMMENDATION_LIMIT,
} = {}) => {
	const requested = Math.min(Math.max(1, Number(limit) || DEFAULT_RECOMMENDATION_LIMIT), MAX_CANDIDATE_LIMIT)
	const normalizedSurface = Object.values(FEED_SURFACES).includes(surface) ? surface : FEED_SURFACES.HOME

	const idString = userId && isValidId(String(userId)) ? String(userId) : null

	// Guest: never cached (user-keyed cache infra), generated fresh.
	if (!idString) {
		const { results } = await getRecommendations({
			userId: null,
			surface: normalizedSurface,
			currentVideoId,
			limit: requested,
		})
		const videos = await hydrateRankedVideos(results.map((result) => result.videoId))
		// Milestone 2 observability: guests bypass the cache entirely (user-keyed
		// cache infra) — surfaced as cacheState 'BYPASS' for the request log.
		return {
			videos,
			metadata: {
				requested,
				cacheHit: false,
				cacheState: 'BYPASS',
				isGuest: true,
				surface: normalizedSurface,
			},
		}
	}

	const cacheKey = buildUserFeedKey(idString, normalizedSurface, currentVideoId || null)

	// HIT: serve cached ranked IDs through fresh public-only hydration.
	// getJSONWithStatus is the observability variant: identical single-GET
	// behavior, but it distinguishes a genuine MISS from Redis being
	// UNAVAILABLE so the API layer can log redis=unavailable (fail-open).
	const cached = await getJSONWithStatus(cacheKey)
	if (cached.status === 'HIT' && isValidFeedPayload(cached.value)) {
		const videos = await hydrateRankedVideos(cached.value.videoIds.slice(0, requested))
		return {
			videos,
			metadata: {
				requested,
				cacheHit: true,
				cacheState: 'HIT',
				isGuest: false,
				surface: normalizedSurface,
			},
		}
	}

	// MISS: run the Phase 2/3 pipeline, then cache the ranked IDs.
	const { results } = await getRecommendations({
		userId: idString,
		surface: normalizedSurface,
		currentVideoId,
		limit: requested,
	})
	const videoIds = results.map((result) => result.videoId)
	// Write failure must never fail the response (setJSON is failure-tolerant).
	// The boolean is observability-only: false → the request log shows
	// redis=unavailable alongside cache=MISS.
	const writeOk = await setJSON(cacheKey, { v: RECOMMENDATION_CACHE_VERSION, videoIds, generatedAt: new Date().toISOString() })

	const videos = await hydrateRankedVideos(videoIds)
	return {
		videos,
		metadata: {
			requested,
			cacheHit: false,
			cacheState: 'MISS',
			isGuest: false,
			surface: normalizedSurface,
			redisDegraded: cached.status === 'UNAVAILABLE' || !writeOk,
		},
	}
}

const recommendationServingService = { getRecommendationFeed, hydrateRankedVideos, DEFAULT_RECOMMENDATION_LIMIT }

export default recommendationServingService
