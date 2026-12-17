// Milestone 2 Phase 1 verification: recommendation cache foundation.
//
// Lightweight standalone script following the src/tests/*.test.mjs convention.
// Run from VECTOR-server/:
//   node src/tests/recommendationCache.test.mjs
//
// Requires a reachable Redis at REDIS_URL (the local dev default is
// redis://localhost:6379). Deliberately standalone: NOT registered in
// run-all.mjs â€” Phase 1 keeps its modifications to the cache/config files.
//
// Covers: set/get roundtrip, TTL application, cache misses, corrupt-JSON
// handling, namespace isolation from BullMQ keys, user invalidation, and
// safe degradation when the Redis connection dies (plus recovery).

import {
	RECOMMENDATION_KEY_PREFIX,
	RECOMMENDATION_CACHE_VERSION,
	FEED_SURFACES,
	buildUserFeedKey,
	get,
	set,
	del,
	exists,
	getJSON,
	setJSON,
	invalidateUserRecommendations,
	getRecommendationCacheClient,
	closeRecommendationCache,
} from '../services/recommendation/recommendationCache.js'
import { RECOMMENDATION_CACHE_TTL_SECONDS } from '../config/env.js'

const assert = (condition, message) => {
	if (!condition) throw new Error(message)
}

const uniqueSuffix = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const testKey = (label) => `${RECOMMENDATION_KEY_PREFIX}v${RECOMMENDATION_CACHE_VERSION}:test:${label}`

// Sample payload matching the Phase 1 cache-value contract: the engine will
// own the exact fields later; the cache only guarantees JSON roundtripping.
const samplePayload = () => ({
	version: RECOMMENDATION_CACHE_VERSION,
	generatedAt: new Date().toISOString(),
	items: [
		{ videoId: 'rec-test-video-1', rank: 1 },
		{ videoId: 'rec-test-video-2', rank: 2 },
	],
})

const testConfigSanity = async () => {
	assert(Number.isInteger(RECOMMENDATION_CACHE_TTL_SECONDS), 'RECOMMENDATION_CACHE_TTL_SECONDS must be an integer')
	assert(
		RECOMMENDATION_CACHE_TTL_SECONDS >= 1 && RECOMMENDATION_CACHE_TTL_SECONDS <= 86400,
		`RECOMMENDATION_CACHE_TTL_SECONDS out of clamp range: ${RECOMMENDATION_CACHE_TTL_SECONDS}`
	)
	console.log(`config sanity passed (RECOMMENDATION_CACHE_TTL_SECONDS=${RECOMMENDATION_CACHE_TTL_SECONDS})`)
}

const testRoundtrip = async () => {
	const key = testKey(`roundtrip-${uniqueSuffix()}`)
	try {
		const payload = samplePayload()
		const setResult = await setJSON(key, payload)
		assert(setResult === true, 'setJSON should resolve true on success')

		const raw = await get(key)
		assert(typeof raw === 'string', 'get should return the serialized string')
		assert(JSON.parse(raw).generatedAt === payload.generatedAt, 'raw string should match the serialized payload')

		const parsed = await getJSON(key)
		if (JSON.stringify(parsed) !== JSON.stringify(payload)) {
			throw new Error('getJSON roundtrip did not return an identical JSON result')
		}
		console.log('set/get + setJSON/getJSON roundtrip passed')
	} finally {
		await del(key)
	}
}

const testTtl = async () => {
	const client = getRecommendationCacheClient()
	const defaultKey = testKey(`ttl-default-${uniqueSuffix()}`)
	const overrideKey = testKey(`ttl-override-${uniqueSuffix()}`)
	try {
		await setJSON(defaultKey, { ok: true })
		const defaultTtl = await client.ttl(defaultKey)
		assert(defaultTtl > 0, `key should carry a positive TTL (got ${defaultTtl})`)
		assert(defaultTtl <= RECOMMENDATION_CACHE_TTL_SECONDS, `default TTL should not exceed the configured value (got ${defaultTtl})`)

		await setJSON(overrideKey, { ok: true }, { ttlSeconds: 120 })
		const overrideTtl = await client.ttl(overrideKey)
		assert(overrideTtl > 0 && overrideTtl <= 120, `override TTL should be in (0, 120] (got ${overrideTtl})`)
		console.log(`ttl passed (default=${defaultTtl}s of ${RECOMMENDATION_CACHE_TTL_SECONDS}, override=${overrideTtl}s of 120)`)
	} finally {
		await del(defaultKey)
		await del(overrideKey)
	}
}

const testCacheMiss = async () => {
	const key = testKey(`missing-${uniqueSuffix()}`)
	const raw = await get(key)
	assert(raw === null, `get on a nonexistent key should resolve null (got ${JSON.stringify(raw)})`)
	const parsed = await getJSON(key)
	assert(parsed === null, `getJSON on a nonexistent key should resolve null (got ${JSON.stringify(parsed)})`)
	assert(await exists(key) === false, 'exists on a nonexistent key should resolve false')
	assert(await del(key) === false, 'del on a nonexistent key should resolve false')
	console.log('cache miss passed (get/getJSON/exists/del on unknown keys are safe)')
}

const testCorruptJson = async () => {
	const client = getRecommendationCacheClient()
	const key = testKey(`corrupt-${uniqueSuffix()}`)
	try {
		// Inject malformed bytes directly, bypassing setJSON, to simulate a
		// payload that is broken inside Redis (partial write, manual edit...).
		await client.set(key, '{"items": [this is not valid json')
		const parsed = await getJSON(key)
		assert(parsed === null, `getJSON should treat malformed JSON as a cache miss (got ${JSON.stringify(parsed)})`)
		assert(await exists(key) === false, 'the corrupt entry should be cleaned up on read')
		console.log('corrupt JSON passed (malformed payload â†’ cache miss, entry removed, process alive)')
	} finally {
		await del(key)
	}
}

const testNamespaceGuard = async () => {
	// Keys produced by the builder share the prefix and version segment.
	const homeKey = buildUserFeedKey('68d111111111111111111111', FEED_SURFACES.HOME)
	assert(homeKey === `${RECOMMENDATION_KEY_PREFIX}v${RECOMMENDATION_CACHE_VERSION}:feed:user:68d111111111111111111111:home`, `unexpected home key: ${homeKey}`)
	assert(homeKey.startsWith(RECOMMENDATION_KEY_PREFIX), 'feed keys must start with the VECTOR:rec: prefix')
	assert(!homeKey.startsWith('bull:'), 'recommendation keys must never collide with BullMQ keys')

	const watchNextKey = buildUserFeedKey('68d111111111111111111111', FEED_SURFACES.WATCH_NEXT, '68e222222222222222222222')
	assert(watchNextKey.endsWith(':watch-next:68e222222222222222222222'), `unexpected watch-next key: ${watchNextKey}`)

	// Deterministic sanitization of unsafe characters in id components.
	const sanitizedKey = buildUserFeedKey('user/1:bad id', FEED_SURFACES.HOME)
	assert(sanitizedKey.endsWith(':feed:user:user1badid:home'), `unsafe key characters must be stripped: ${sanitizedKey}`)

	// Programming mistakes throw (helpers then convert them to safe misses).
	let threw = false
	try {
		buildUserFeedKey('u1', 'unknown-surface')
	} catch {
		threw = true
	}
	assert(threw, 'unknown surfaces must be rejected')

	threw = false
	try {
		buildUserFeedKey('u1', FEED_SURFACES.WATCH_NEXT)
	} catch {
		threw = true
	}
	assert(threw, 'watch-next without a videoId must be rejected')

	// The namespace guard refuses BullMQ keyspace writes/reads outright.
	assert(await set('bull:video-processing-queue:1', 'poison') === false, 'set must refuse keys outside the recommendation namespace')
	assert(await get('bull:video-processing-queue:1') === null, 'get must refuse keys outside the recommendation namespace')
	console.log('namespace guard passed (VECTOR:rec: isolation from bull:* enforced)')
}

const testInvalidation = async () => {
	const userA = `rec-test-user-A-${uniqueSuffix()}`
	const userB = `rec-test-user-B-${uniqueSuffix()}`
	const videoA1 = '68eaaaaaaaaaaaaaaaaaaaaa1'
	const videoA2 = '68eaaaaaaaaaaaaaaaaaaaaa2'
	const keys = [
		buildUserFeedKey(userA, FEED_SURFACES.HOME),
		buildUserFeedKey(userA, FEED_SURFACES.WATCH_NEXT, videoA1),
		buildUserFeedKey(userA, FEED_SURFACES.WATCH_NEXT, videoA2),
		buildUserFeedKey(userB, FEED_SURFACES.HOME),
	]
	try {
		for (const key of keys) {
			assert(await setJSON(key, samplePayload()) === true, `setup write failed for ${key}`)
		}
		const result = await invalidateUserRecommendations(userA)
		assert(result.invalidated === 3, `expected 3 keys invalidated for user A (got ${result.invalidated})`)
		assert(await exists(keys[0]) === false, 'home feed key for user A should be gone')
		assert(await exists(keys[1]) === false, 'watch-next key 1 for user A should be gone')
		assert(await exists(keys[2]) === false, 'watch-next key 2 for user A should be gone')
		assert(await exists(keys[3]) === true, 'user B feed keys must survive user A invalidation')
		console.log('invalidation passed (home + all watch-next keys removed, other users untouched)')
	} finally {
		await Promise.all(keys.map((key) => del(key)))
	}
}

const testRedisFailureDegradation = async () => {
	const failKey = testKey(`failure-${uniqueSuffix()}`)
	const recoverKey = testKey(`recovery-${uniqueSuffix()}`)
	try {
		// Simulate a dead connection: force-kill the socket the way an abrupt
		// Redis outage leaves it. Every cache operation must resolve to a safe
		// miss/fallback quickly instead of hanging or throwing.
		const client = getRecommendationCacheClient()
		client.disconnect()

		const startedAt = Date.now()
		const missValue = await getJSON(failKey)
		const setValue = await set(failKey, 'x')
		const existsValue = await exists(failKey)
		const invalidateValue = await invalidateUserRecommendations('rec-test-failure-user')
		const elapsed = Date.now() - startedAt

		assert(missValue === null, `getJSON must degrade to a cache miss on Redis failure (got ${JSON.stringify(missValue)})`)
		assert(setValue === false, 'set must degrade to false on Redis failure')
		assert(existsValue === false, 'exists must degrade to false on Redis failure')
		assert(invalidateValue.invalidated === 0, 'invalidation must degrade to 0 keys on Redis failure')
		assert(elapsed < 5000, `failure-path operations must be bounded (took ${elapsed}ms)`)
		console.log(`redis failure degradation passed (safe miss/false within ${elapsed}ms, process alive)`)

		// Recovery: close the dead client, let the module spin up a fresh one.
		await closeRecommendationCache()
		const payload = samplePayload()
		assert(await setJSON(recoverKey, payload) === true, 'cache should reconnect and accept writes after recovery')
		const parsed = await getJSON(recoverKey)
		assert(parsed !== null && parsed.generatedAt === payload.generatedAt, 'roundtrip should work after recovery')
		console.log('recovery after redis failure passed')
	} finally {
		await del(recoverKey)
		await closeRecommendationCache()
	}
}

const run = async () => {
	await testConfigSanity()

	// Preflight: the cache tests need a reachable Redis.
	const client = getRecommendationCacheClient()
	try {
		const pong = await client.ping()
		assert(pong === 'PONG', `unexpected ping reply: ${pong}`)
	} catch (error) {
		console.error(`Redis is not reachable at REDIS_URL â€” the cache verification cannot run. (${error.message})`)
		process.exit(1)
	}

	await testRoundtrip()
	await testTtl()
	await testCacheMiss()
	await testCorruptJson()
	await testNamespaceGuard()
	await testInvalidation()
	await testRedisFailureDegradation()

	await closeRecommendationCache()
	console.log('ALL recommendation cache tests passed')
}

run().catch((error) => {
	console.error('Recommendation cache tests failed:', error)
	closeRecommendationCache().finally(() => process.exit(1))
})

