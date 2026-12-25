// Recommendation cache (Milestone 2 â€” Phase 1: infrastructure only).
//
// A dedicated, failure-tolerant Redis cache for the recommendation system,
// logically SEPARATE from BullMQ's Redis usage:
//
//   BullMQ (queues/videoQueue.js, queues/videoCleanupQueue.js)
//     - keys live under bull:*
//     - its connections REQUIRE maxRetriesPerRequest: null, because blocking
//       worker commands must never be killed by retry limits
//
//   Recommendation cache (this module)
//     - keys live under the versioned VECTOR:rec:* namespace (never bull:*)
//     - sits on the API request path, so it must FAIL FAST and degrade to a
//       cache miss instead of hanging an API request during a Redis outage
//       (bounded retries + bounded connect timeout + per-op timeout below)
//
// The cache is an OPTIMIZATION, never a hard dependency: every operation
// catches its own errors and resolves to a safe miss/fallback value, so the
// recommendation computation can always fall through to PostgreSQL-backed
// candidate and repository queries.
//
// Key scheme (all keys share the prefix AND a version segment, so bumping
// RECOMMENDATION_CACHE_VERSION alone cleanly orphans every payload produced
// by an older algorithm â€” stale entries simply expire via TTL):
//   VECTOR:rec:v{N}:feed:user:{userId}:home
//   VECTOR:rec:v{N}:feed:user:{userId}:watch-next:{videoId}
//   VECTOR:rec:v{N}:feed:user:{userId}:categories
// The guest category rail has its own shared `VECTOR:categories:*` key below.
//
// User feed keys are restricted to those three surfaces. Raw Redis commands
// must not be scattered through controllers/services â€” all access goes through this
// module, which centralizes key generation, serialization, TTL, error
// handling and logging. Values are never logged (only keys + metadata).

import { createRedis, closeRedisClient } from '../../config/redis.js'
import { RECOMMENDATION_CACHE_TTL_SECONDS } from '../../config/env.js'
import { sanitizeSensitiveOutput } from '../../utils/sanitizeSensitiveOutput.js'

export const RECOMMENDATION_KEY_PREFIX = 'VECTOR:rec:'

// Bump this (and it alone) whenever the recommendation algorithm changes in a
// way that makes previously cached results invalid. Old keys are never read
// again and expire via their TTL.
export const RECOMMENDATION_CACHE_VERSION = 1

// The surfaces a user's recommendations are cached for (Phase 1 + the
// homepage category rail). CATEGORIES is served by categoryRailService.js â€”
// same user-keyed scheme, so invalidateUserRecommendations() covers it too.
export const FEED_SURFACES = Object.freeze({
	HOME: 'home',
	WATCH_NEXT: 'watch-next',
	CATEGORIES: 'categories',
	// News uses the same bounded Redis helpers but stores quote IDs in a
	// separate surface, so its payloads can never be interpreted as videos.
	NEWS: 'news',
	NEWS_CATEGORIES: 'news-categories',
})

// ---- Hybrid Velocity Category Rail (guest surface) --------------------------
//
// The categoryVelocityWorker recomputes the GUEST rail every 30 minutes and
// stores it under this SHARED key (no user data inside â€” the user-keyed
// namespace guard in assertRecommendationKey is deliberately bypassed here,
// documented in the helpers below). The API's guest path reads this key as an
// O(1) hit; a 24h TTL is the safety net if the worker stops publishing.
export const GUEST_CATEGORY_RAIL_KEY = 'VECTOR:categories:guest_rail'
export const GUEST_CATEGORY_RAIL_TTL_SECONDS = 24 * 60 * 60

// Hard per-operation ceiling so a wedged Redis connection can never hang an
// API request even in pathological cases (bounded retries already cover the
// common outage modes; this is the backstop). Deliberately a constant, not
// an env knob â€” it is a safety bound, not a tuning parameter.
const CACHE_OP_TIMEOUT_MS = 2000

// SCAN page size for invalidateUserRecommendations â€” bounds each round trip
// so invalidating one user can never block other Redis traffic for long.
const SCAN_BATCH_SIZE = 100

// Request-path cache options. Deliberately DIFFERENT from BullMQ's:
// - maxRetriesPerRequest: 2 (not null) â€” queued commands fail after two
//   unsuccessful reconnect attempts instead of pending forever, so a Redis
//   outage surfaces as a fast cache miss, never a hung request.
// - connectTimeout: 5000 â€” bounds the wait on hosts that blackhole instead
//   of refusing (ECONNREFUSED already fails immediately).
const RECOMMENDATION_CACHE_REDIS_OPTIONS = {
	maxRetriesPerRequest: 2,
	connectTimeout: 5000,
}

// Lazily created singleton (same pattern as queues/videoQueue.js): importing
// this module never opens a Redis connection â€” the first cache operation
// does. Lifecycle logging (connect/ready/reconnecting/error/close) is
// attached by the shared createRedis() factory, so no extra listeners here.
let clientInstance = null

const getClient = () => {
	if (!clientInstance) {
		clientInstance = createRedis(RECOMMENDATION_CACHE_REDIS_OPTIONS)
	}
	return clientInstance
}

/**
 * Diagnostic/ops/test access to the underlying client (health checks, tests).
 * Recommendation code must use the get/set/getJSON/setJSON/del/exists
 * helpers â€” raw commands do not get namespace guards or error handling.
 */
export const getRecommendationCacheClient = () => getClient()

/** Closes the cache connection (no-op if this process never used the cache). */
export const closeRecommendationCache = async () => {
	if (!clientInstance) return
	const client = clientInstance
	clientInstance = null
	try {
		await closeRedisClient(client)
	} catch {
		// quit() needs a live connection; force-kill instead so shutdown never
		// hangs on a dead socket.
		client.disconnect()
	}
	console.log(`[REC-CACHE] closed timestamp=${new Date().toISOString()}`)
}

const logCacheError = (operation, key, error) => {
	console.error(
		`[REC-CACHE] error operation=${operation} key=${key} code=${error?.code || 'UNKNOWN'} error=${sanitizeSensitiveOutput(error?.message || String(error))} timestamp=${new Date().toISOString()}`
	)
}

// Races the Redis command against CACHE_OP_TIMEOUT_MS; the losing underlying
// command still settles on its own (bounded by maxRetriesPerRequest), so no
// unbounded pending promises leak.
const withTimeout = (promise, operation, key) => {
	let timeoutId
	const timeoutPromise = new Promise((_, reject) => {
		timeoutId = setTimeout(() => {
			const error = new Error(
				`Redis cache operation "${operation}" timed out after ${CACHE_OP_TIMEOUT_MS}ms`
			)
			error.code = 'REC_CACHE_OP_TIMEOUT'
			reject(error)
		}, CACHE_OP_TIMEOUT_MS)
	})
	return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() =>
		clearTimeout(timeoutId)
	)
}

// Mirrors the charset convention of buildCleanupJobId() in
// queues/videoCleanupQueue.js: keep [A-Za-z0-9_-] only. Deterministic, and
// Existing 24-character hexadecimal IDs pass through unchanged.
const KEY_PART_UNSAFE_RE = /[^A-Za-z0-9_-]/g

const sanitizeKeyPart = (value, name) => {
	const safe = String(value ?? '').replace(KEY_PART_UNSAFE_RE, '')
	if (!safe) {
		throw new Error(
			`[rec-cache] ${name} cannot be reduced to a non-empty cache key component`
		)
	}
	return safe
}

// Architectural guard: every operation refuses keys outside the
// recommendation namespace, so recommendation data can never mix with (or
// clobber) BullMQ's bull:* keyspace.
const assertRecommendationKey = (key) => {
	if (
		typeof key !== 'string' ||
		key.length === 0 ||
		!key.startsWith(RECOMMENDATION_KEY_PREFIX)
	) {
		const got = typeof key === 'string' ? `"${key.slice(0, 80)}"` : typeof key
		throw new Error(
			`[rec-cache] refusing to operate on key outside the "${RECOMMENDATION_KEY_PREFIX}" namespace (got: ${got}) â€” recommendation keys must never collide with BullMQ keys`
		)
	}
}

// Central TTL resolution: unset â†’ configured default; invalid values never
// crash the request â€” they warn and fall back to the default.
const resolveTtl = (ttlSeconds) => {
	if (ttlSeconds === undefined || ttlSeconds === null) {
		return RECOMMENDATION_CACHE_TTL_SECONDS
	}
	const parsed = Number.parseInt(ttlSeconds, 10)
	if (!Number.isFinite(parsed) || parsed < 1) {
		console.warn(
			`[REC-CACHE] invalid ttlSeconds=${ttlSeconds} â€” falling back to RECOMMENDATION_CACHE_TTL_SECONDS=${RECOMMENDATION_CACHE_TTL_SECONDS} timestamp=${new Date().toISOString()}`
		)
		return RECOMMENDATION_CACHE_TTL_SECONDS
	}
	return parsed
}

/**
 * Builds the deterministic cache key for a user's recommendation feed.
 * Throws on unknown surfaces and on a watch-next key without a videoId â€”
 * callers reach these errors only on programming mistakes, and every cache
 * helper converts them into a safe miss.
 */
export const buildUserFeedKey = (userId, surface, videoId = null) => {
	if (!Object.values(FEED_SURFACES).includes(surface)) {
		throw new Error(
			`[rec-cache] unknown feed surface "${String(surface)}" â€” expected one of: ${Object.values(FEED_SURFACES).join(', ')}`
		)
	}
	let key = `${RECOMMENDATION_KEY_PREFIX}v${RECOMMENDATION_CACHE_VERSION}:feed:user:${sanitizeKeyPart(userId, 'userId')}:${surface}`
	if (surface === FEED_SURFACES.WATCH_NEXT) {
		if (videoId === undefined || videoId === null || String(videoId) === '') {
			throw new Error('[rec-cache] watch-next feed keys require a videoId')
		}
		key += `:${sanitizeKeyPart(videoId, 'videoId')}`
	}
	return key
}

/** Raw string GET. Resolves to the cached string or null (miss/failure). */
export const get = async (key) => {
	try {
		assertRecommendationKey(key)
		const client = getClient()
		const value = await withTimeout(client.get(key), 'get', key)
		console.log(
			`[REC-CACHE] ${value === null ? 'miss' : 'hit'} key=${key} timestamp=${new Date().toISOString()}`
		)
		return value
	} catch (error) {
		logCacheError('get', key, error)
		return null
	}
}

/**
 * Raw string SET with the configured (or overridden) TTL.
 * Resolves to true on success, false on any failure â€” never throws.
 */
export const set = async (key, value, { ttlSeconds } = {}) => {
	const ttl = resolveTtl(ttlSeconds)
	try {
		assertRecommendationKey(key)
		const client = getClient()
		const result = await withTimeout(client.set(key, value, 'EX', ttl), 'set', key)
		if (result === 'OK') {
			console.log(
				`[REC-CACHE] set key=${key} ttlSeconds=${ttl} timestamp=${new Date().toISOString()}`
			)
			return true
		}
		logCacheError('set', key, new Error(`Unexpected SET reply: ${result}`))
		return false
	} catch (error) {
		logCacheError('set', key, error)
		return false
	}
}

/** Raw DEL. Resolves to true when a key was actually removed â€” never throws. */
export const del = async (key) => {
	try {
		assertRecommendationKey(key)
		const client = getClient()
		const count = await withTimeout(client.del(key), 'del', key)
		console.log(
			`[REC-CACHE] delete key=${key} deleted=${count} timestamp=${new Date().toISOString()}`
		)
		return count > 0
	} catch (error) {
		logCacheError('del', key, error)
		return false
	}
}

/** EXISTS check. Resolves to false on miss or on any failure â€” never throws. */
export const exists = async (key) => {
	try {
		assertRecommendationKey(key)
		const client = getClient()
		const count = await withTimeout(client.exists(key), 'exists', key)
		return count > 0
	} catch (error) {
		logCacheError('exists', key, error)
		return false
	}
}

/**
 * JSON GET. Invalid/corrupt payloads are treated as a cache miss (and the
 * broken entry is deleted best-effort so the next write starts clean).
 * Resolves to the parsed value or null â€” never throws.
 */
export const getJSON = async (key) => {
	const raw = await get(key)
	if (raw === null) return null
	try {
		return JSON.parse(raw)
	} catch {
		console.warn(
			`[REC-CACHE] corrupt JSON payload â€” treating as cache miss and deleting key=${key} timestamp=${new Date().toISOString()}`
		)
		await del(key)
		return null
	}
}

/**
 * Observability variant of getJSON (Milestone 2 â€” diagnostics ONLY): the SAME
 * single Redis GET with the SAME miss/timeout/failure semantics, but it
 * distinguishes a genuine MISS from Redis being UNAVAILABLE so the serving
 * layer can log cache=HIT|MISS vs redis=unavailable. Purely additive â€”
 * getJSON/setJSON behavior is untouched and no extra Redis commands run.
 * Resolves to { value, status: 'HIT' | 'MISS' | 'UNAVAILABLE' } â€” never throws.
 */
export const getJSONWithStatus = async (key) => {
	try {
		assertRecommendationKey(key)
		const client = getClient()
		const raw = await withTimeout(client.get(key), 'get', key)
		if (raw === null) return { value: null, status: 'MISS' }
		try {
			return { value: JSON.parse(raw), status: 'HIT' }
		} catch {
			console.warn(
				`[REC-CACHE] corrupt JSON payload â€” treating as cache miss and deleting key=${key} timestamp=${new Date().toISOString()}`
			)
			await del(key)
			return { value: null, status: 'MISS' }
		}
	} catch (error) {
		logCacheError('getJSONWithStatus', key, error)
		return { value: null, status: 'UNAVAILABLE' }
	}
}

/**
 * JSON SET with TTL. Unserializable values (e.g. circular structures) are
 * logged and reported as false instead of crashing the request.
 */
export const setJSON = async (key, value, opts = {}) => {
	let serialized
	try {
		serialized = JSON.stringify(value)
	} catch (error) {
		logCacheError('setJSON', key, error)
		return false
	}
	return set(key, serialized, opts)
}

/**
 * Stores the guest category rail (Hybrid Velocity worker output).
 *
 * Deliberately does NOT go through assertRecommendationKey: this is a SHARED
 * guest key (zero user data, zero cross-user leakage risk) that lives outside
 * the `VECTOR:rec:*` user-key namespace by design â€” it still sits under
 * `VECTOR:*`, so it can never collide with BullMQ's `bull:*` keyspace.
 * Serialized with a version + generatedAt marker; 24h TTL as the safety net
 * (the worker overwrites it every 30 minutes). Never throws.
 *
 * @param {Array<object>} categoriesArray - rail-shaped categories (id, name, slug, â€¦)
 * @returns {boolean} true when stored
 */
export const setGuestCategoryRail = async (categoriesArray) => {
	try {
		if (!Array.isArray(categoriesArray)) return false
		const client = getClient()
		const serialized = JSON.stringify({
			v: RECOMMENDATION_CACHE_VERSION,
			categories: categoriesArray,
			generatedAt: new Date().toISOString(),
		})
		const result = await withTimeout(
			client.set(GUEST_CATEGORY_RAIL_KEY, serialized, 'EX', GUEST_CATEGORY_RAIL_TTL_SECONDS),
			'set',
			GUEST_CATEGORY_RAIL_KEY
		)
		if (result === 'OK') {
			console.log(
				`[REC-CACHE] guest category rail stored key=${GUEST_CATEGORY_RAIL_KEY} categories=${categoriesArray.length} ttlSeconds=${GUEST_CATEGORY_RAIL_TTL_SECONDS} timestamp=${new Date().toISOString()}`
			)
			return true
		}
		logCacheError('setGuestCategoryRail', GUEST_CATEGORY_RAIL_KEY, new Error(`Unexpected SET reply: ${result}`))
		return false
	} catch (error) {
		logCacheError('setGuestCategoryRail', GUEST_CATEGORY_RAIL_KEY, error)
		return false
	}
}

/**
 * Reads the guest category rail. Resolves to the rail-shaped array or null
 * (miss / worker has not published yet / Redis unavailable / corrupt payload
 * â€” corrupt entries are deleted best-effort). Never throws.
 */
export const getGuestCategoryRail = async () => {
	try {
		const client = getClient()
		const raw = await withTimeout(client.get(GUEST_CATEGORY_RAIL_KEY), 'get', GUEST_CATEGORY_RAIL_KEY)
		if (raw === null) return null
		try {
			const parsed = JSON.parse(raw)
			return Array.isArray(parsed?.categories) ? parsed.categories : null
		} catch {
			console.warn(
				`[REC-CACHE] corrupt guest category rail payload â€” treating as miss and deleting key=${GUEST_CATEGORY_RAIL_KEY} timestamp=${new Date().toISOString()}`
			)
			await del(GUEST_CATEGORY_RAIL_KEY)
			return null
		}
	} catch (error) {
		logCacheError('getGuestCategoryRail', GUEST_CATEGORY_RAIL_KEY, error)
		return null
	}
}

/**
 * Invalidates the shared guest category rail (Hybrid Velocity). Called by the
 * admin category service whenever a category is created/updated/deleted so a
 * stale pinned/velocity ordering never outlives the mutation â€” the next guest
 * request falls through to the sticky/priority/usage-ordered DB fallback and
 * the worker republishes within its 30-minute cadence. Fail-open: never
 * throws, resolves to true when a key was actually removed.
 */
export const invalidateGuestCategoryRail = async () => {
	try {
		const client = getClient()
		const deleted = await withTimeout(
			client.del(GUEST_CATEGORY_RAIL_KEY),
			'del',
			GUEST_CATEGORY_RAIL_KEY
		)
		if (deleted > 0) {
			console.log(
				`[REC-CACHE] guest category rail invalidated key=${GUEST_CATEGORY_RAIL_KEY} timestamp=${new Date().toISOString()}`
			)
		}
		return deleted > 0
	} catch (error) {
		logCacheError('invalidateGuestCategoryRail', GUEST_CATEGORY_RAIL_KEY, error)
		return false
	}
}

/**
 * Invalidates every cached recommendation feed for one user (home + all
 * watch-next:{videoId} entries) by SCAN-matching the user's key segment.
 *
 * Non-blocking by design (SCAN, batched DEL) and failure-tolerant: resolves
 * to { invalidated } with the number of keys removed (0 when Redis is
 * unavailable). Phase 1 wires this nowhere â€” invalidation hooks into
 * WatchHistory/Interaction/Save arrive in a later phase.
 */
export const invalidateUserRecommendations = async (userId) => {
	const result = { invalidated: 0 }
	try {
		const id = sanitizeKeyPart(userId, 'userId')
		const pattern = `${RECOMMENDATION_KEY_PREFIX}v${RECOMMENDATION_CACHE_VERSION}:feed:user:${id}:*`
		const client = getClient()
		let cursor = '0'
		do {
			const [nextCursor, keys] = await withTimeout(
				client.scan(cursor, 'MATCH', pattern, 'COUNT', SCAN_BATCH_SIZE),
				'invalidate-scan',
				pattern
			)
			cursor = nextCursor
			if (keys.length > 0) {
				result.invalidated += await withTimeout(
					client.del(...keys),
					'invalidate-del',
					pattern
				)
			}
		} while (cursor !== '0')
		console.log(
			`[REC-CACHE] invalidated user=${id} keys=${result.invalidated} timestamp=${new Date().toISOString()}`
		)
		return result
	} catch (error) {
		logCacheError('invalidateUserRecommendations', `user=${userId}`, error)
		return result
	}
}

export default {
	RECOMMENDATION_KEY_PREFIX,
	RECOMMENDATION_CACHE_VERSION,
	FEED_SURFACES,
	GUEST_CATEGORY_RAIL_KEY,
	buildUserFeedKey,
	get,
	set,
	del,
	delete: del,
	exists,
	getJSON,
	getJSONWithStatus,
	setJSON,
	setGuestCategoryRail,
	getGuestCategoryRail,
	invalidateGuestCategoryRail,
	invalidateUserRecommendations,
	getRecommendationCacheClient,
	closeRecommendationCache,
}

