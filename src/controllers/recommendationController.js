// Recommendation HTTP controller (Milestone 2 — Phase 4).
//
// THIN by design: validate → call the serving service → respond. All
// candidate/scoring/ranking/caching logic stays in
// src/services/recommendation/* (Phase 1–3). No recommendation engine code
// may live here.
//
// Response contract: the existing project envelope
//   { success, message, data, pagination }
// with `data` = transformVideoToSchema video cards (VideoCard-compatible for
// VideoGrid / RelatedVideos consumers). Internal scores are NOT exposed.

import asyncHandler from '../utils/asyncHandler.js'
import { logRecommendationRequest, resolveRecommendationRequestId } from '../utils/recommendationLogger.js'
import { getPublicVideoById } from '../repositories/videoRepository.js'
import { isValidId } from '../utils/id.js'
import { PUBLIC_VIDEO_STATUSES, MAX_CANDIDATE_LIMIT } from '../services/recommendation/candidateService.js'
import { FEED_SURFACES } from '../services/recommendation/recommendationCache.js'
import {
	getCategoryRail,
	DEFAULT_CATEGORY_RAIL_LIMIT,
	MAX_CATEGORY_RAIL_LIMIT,
} from '../services/recommendation/categoryRailService.js'
import {
	getRecommendationFeed,
	DEFAULT_RECOMMENDATION_LIMIT,
} from '../services/recommendation/recommendationServingService.js'
import {
	getNewsRecommendationFeed,
	DEFAULT_NEWS_RECOMMENDATION_LIMIT,
} from '../services/recommendation/newsRecommendationServingService.js'
import { NEWS_RECOMMENDATION_CONFIG } from '../services/recommendation/newsScoringConfig.js'
import { readQuoteGuestId } from '../utils/quoteGuestIdentity.js'
import {
	getNewsCategoryRail,
	DEFAULT_NEWS_CATEGORY_RAIL_LIMIT,
	MAX_NEWS_CATEGORY_RAIL_LIMIT,
} from '../services/recommendation/newsCategoryRailService.js'

// Bounds the client-supplied limit to the recommendation-service ceiling
// (MAX_CANDIDATE_LIMIT) — no unbounded requests, consistent with Phase 2/3.
const resolveLimit = (req) => {
	const parsed = Number.parseInt(req.query.limit ?? '', 10)
	if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_RECOMMENDATION_LIMIT
	return Math.min(parsed, MAX_CANDIDATE_LIMIT)
}

// Better Auth user ids reach the engine as strings; prefer whichever id field
// the session user carries (id is the Better Auth default, _id the legacy
// one) and let the engine validate the legacy 24-character ID shape (null → guest).
const resolveUserId = (req) => {
	const id = req.user?.id ?? req.user?._id ?? null
	return id === undefined || id === null || id === '' ? null : String(id)
}

// Observability (Milestone 2): auth is logged as a coarse guest|authenticated
// state only — never ids, emails or session material.
const resolveAuthState = (req) => (resolveUserId(req) ? 'authenticated' : 'guest')

// Category rail: the rail is a discovery surface, never the full directory —
// the client may not push the result past the 18-category server ceiling.
const resolveRailLimit = (req) => {
	const parsed = Number.parseInt(req.query.limit ?? '', 10)
	if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_CATEGORY_RAIL_LIMIT
	return Math.min(parsed, MAX_CATEGORY_RAIL_LIMIT)
}

export const getNewsCategoryRailRecommendations = asyncHandler(async (req, res) => {
	const parsed = Number.parseInt(req.query.limit ?? '', 10)
	const limit = !Number.isFinite(parsed) || parsed < 1
		? DEFAULT_NEWS_CATEGORY_RAIL_LIMIT
		: Math.min(parsed, MAX_NEWS_CATEGORY_RAIL_LIMIT)
	const requestId = resolveRecommendationRequestId(req.query.reqId)
	const startedAt = Date.now()
	const userId = resolveUserId(req)
	try {
		const result = await getNewsCategoryRail({
			userId,
			anonymousId: readQuoteGuestId(req),
			limit,
		})
		logRecommendationRequest({
			request: requestId,
			surface: 'news-categories',
			auth: userId ? 'authenticated' : 'guest',
			cache: result.metadata.cacheState,
			...(result.metadata.redisDegraded ? { redis: 'unavailable' } : {}),
			personalized: result.metadata.personalized,
			results: result.categories.length,
			duration: `${Date.now() - startedAt}ms`,
		})
		return res.status(200).json({
			success: true,
			message: 'News category rail fetched successfully',
			data: result.categories,
			personalized: result.metadata.personalized,
			pagination: { count: result.categories.length, limit: result.metadata.requested },
		})
	} catch (error) {
		logRecommendationRequest({
			request: requestId,
			surface: 'news-categories',
			auth: userId ? 'authenticated' : 'guest',
			status: 'failed',
			error: error?.name || 'unknown',
			duration: `${Date.now() - startedAt}ms`,
		})
		throw error
	}
})

const parseBoundedPositiveInteger = (value, fallback, max) => {
	if (value === undefined) return fallback
	if (typeof value !== 'string' || !/^\d+$/.test(value)) return null
	const parsed = Number(value)
	return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, max) : null
}

/**
 * GET /api/recommendations/news?page=1&limit=12
 * Independent quote recommender; does not use the video candidate pipeline.
 */
export const getNewsRecommendations = asyncHandler(async (req, res) => {
	const page = parseBoundedPositiveInteger(req.query.page, 1, 10000)
	const limit = parseBoundedPositiveInteger(
		req.query.limit,
		DEFAULT_NEWS_RECOMMENDATION_LIMIT,
		NEWS_RECOMMENDATION_CONFIG.maxPageSize
	)
	if (page === null || limit === null) {
		return res.status(400).json({ success: false, message: 'page and limit must be positive integers' })
	}

	const requestId = resolveRecommendationRequestId(req.query.reqId)
	const startedAt = Date.now()
	const userId = resolveUserId(req)
	try {
		const result = await getNewsRecommendationFeed({
			userId,
			anonymousId: readQuoteGuestId(req),
			page,
			limit,
		})
		logRecommendationRequest({
			request: requestId,
			surface: 'news',
			auth: userId ? 'authenticated' : 'guest',
			cache: result.metadata.cacheState,
			...(result.metadata.redisDegraded ? { redis: 'unavailable' } : {}),
			personalized: result.metadata.personalized,
			results: result.quotes.length,
			duration: `${Date.now() - startedAt}ms`,
		})
		return res.status(200).json({
			success: true,
			message: 'News recommendations fetched successfully',
			data: result.quotes,
			pagination: result.pagination,
		})
	} catch (error) {
		logRecommendationRequest({
			request: requestId,
			surface: 'news',
			auth: userId ? 'authenticated' : 'guest',
			status: 'failed',
			error: error?.name || 'unknown',
			duration: `${Date.now() - startedAt}ms`,
		})
		throw error
	}
})

/**
 * GET /api/recommendations/categories?limit=18
 * Homepage category rail. Affinity-ranked (recent interests first) for
 * authenticated users; deterministic fallback ordering for guests and
 * cold-start users. Only ACTIVE categories, max 18, guest-safe.
 */
export const getCategoryRailRecommendations = asyncHandler(async (req, res) => {
	const requestId = resolveRecommendationRequestId(req.query.reqId)
	const startedAt = Date.now()

	try {
		const { categories, metadata } = await getCategoryRail({
			userId: resolveUserId(req),
			limit: resolveRailLimit(req),
		})

		logRecommendationRequest({
			request: requestId,
			surface: 'categories',
			auth: resolveAuthState(req),
			cache: metadata.cacheState,
			...(metadata.redisDegraded ? { redis: 'unavailable' } : {}),
			personalized: metadata.personalized,
			results: categories.length,
			duration: `${Date.now() - startedAt}ms`,
		})

		return res.status(200).json({
			success: true,
			message: 'Category rail fetched successfully',
			data: categories,
			pagination: { count: categories.length, limit: metadata.requested },
		})
	} catch (error) {
		logRecommendationRequest({
			request: requestId,
			surface: 'categories',
			auth: resolveAuthState(req),
			status: 'failed',
			error: error?.name || 'unknown',
			duration: `${Date.now() - startedAt}ms`,
		})
		throw error
	}
})

/**
 * GET /api/recommendations
 * Personalized (logged-in) or generic cold-start (guest) home feed.
 */
export const getRecommendations = asyncHandler(async (req, res) => {
	// Milestone 2 observability: correlation id from the client's ?reqId=
	// (sanitized) or a fresh server-generated rec-* id. Query-param based so
	// no CORS/header behavior changes. Purely for log correlation.
	const requestId = resolveRecommendationRequestId(req.query.reqId)
	const startedAt = Date.now()

	try {
		const { videos, metadata } = await getRecommendationFeed({
			userId: resolveUserId(req),
			surface: FEED_SURFACES.HOME,
			limit: resolveLimit(req),
		})

		logRecommendationRequest({
			request: requestId,
			surface: FEED_SURFACES.HOME,
			auth: resolveAuthState(req),
			cache: metadata.cacheState,
			...(metadata.redisDegraded ? { redis: 'unavailable' } : {}),
			results: videos.length,
			duration: `${Date.now() - startedAt}ms`,
		})

		return res.status(200).json({
			success: true,
			message: 'Recommendations fetched successfully',
			data: videos,
			pagination: { count: videos.length, limit: metadata.requested },
		})
	} catch (error) {
		logRecommendationRequest({
			request: requestId,
			surface: FEED_SURFACES.HOME,
			auth: resolveAuthState(req),
			status: 'failed',
			error: error?.name || 'unknown',
			duration: `${Date.now() - startedAt}ms`,
		})
		throw error
	}
})

/**
 * GET /api/recommendations/watch-next?videoId=<id>
 * Context-aware recommendations for the video being watched. The current
 * video must exist and be publicly available; it is always excluded from the
 * results (Phase 2 exclusion, re-verified here at the serving boundary).
 */
export const getWatchNextRecommendations = asyncHandler(async (req, res) => {
	const { videoId } = req.query
	const idString = videoId === undefined || videoId === null ? '' : String(videoId)
	if (idString === '' || !isValidId(idString)) {
		return res.status(400).json({
			success: false,
			message: 'A valid videoId query parameter is required',
		})
	}

	// The current video must be publicly available (same contract as every
	// feed service) — one bounded single-id lookup.
	const currentVideo = await getPublicVideoById(idString)
	if (!currentVideo || !PUBLIC_VIDEO_STATUSES.includes(currentVideo.status)) {
		return res.status(404).json({
			success: false,
			message: 'Current video not found or not available',
		})
	}

	const requestId = resolveRecommendationRequestId(req.query.reqId)
	const startedAt = Date.now()

	try {
		const { videos, metadata } = await getRecommendationFeed({
			userId: resolveUserId(req),
			surface: FEED_SURFACES.WATCH_NEXT,
			currentVideoId: idString,
			limit: resolveLimit(req),
		})

		logRecommendationRequest({
			request: requestId,
			surface: FEED_SURFACES.WATCH_NEXT,
			video: idString,
			auth: resolveAuthState(req),
			cache: metadata.cacheState,
			...(metadata.redisDegraded ? { redis: 'unavailable' } : {}),
			results: videos.length,
			duration: `${Date.now() - startedAt}ms`,
		})

		return res.status(200).json({
			success: true,
			message: 'Watch-next recommendations fetched successfully',
			data: videos,
			pagination: { count: videos.length, limit: metadata.requested },
		})
	} catch (error) {
		logRecommendationRequest({
			request: requestId,
			surface: FEED_SURFACES.WATCH_NEXT,
			video: idString,
			auth: resolveAuthState(req),
			status: 'failed',
			error: error?.name || 'unknown',
			duration: `${Date.now() - startedAt}ms`,
		})
		throw error
	}
})
