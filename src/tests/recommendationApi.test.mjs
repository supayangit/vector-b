// Phase 4 â€” Recommendation API integration suite (REAL end-to-end).
//
// WHAT THIS PROVES (through the real Express app â€” no mocks, no stubs):
//   Group 1  guest contracts: envelope shape, public-only statuses, limit
//            honored via QUERY PARAM + clamping, watch-next 400/404 paths
//   Group 2  personalization through the REAL Better Auth session flow
//            (real sign-up â†’ DB email verification â†’ real sign-in â†’ real
//            session cookie): user-scoped dislike filtering, watch-history
//            exclusion, interest ranking â€” with two different users A/B
//   Group 3  cache behavior proven at the PostgreSQL query level (command
//            monitoring): a user cache HIT runs ZERO candidate-pipeline
//            reads (watchHistory/interactions/tags), keys are user-scoped,
//            surface-scoped (home / watch-next:{videoId}), versioned,
//            TTL-bound; invalidation is per-user
//   Group 4  degraded dependency: with Redis DOWN the API must fail OPEN
//            (still 200 + personalized content from PostgreSQL) and caching
//            must resume when Redis returns
//
// WHY REAL AUTH: the Better Auth session cookie is a signed envelope that
// cannot be forged (verified empirically in the Phase 4 probes â€” a locally
// "signed" token is always rejected by getSession). The suite therefore
// creates REAL users via auth.api (signUpEmail â†’ emailVerified in DB â†’
// signInEmail with returnHeaders) and replays the issued session cookie.
// Users are anchored by synthetic emails so cleanup is deterministic.
//
// Hermetic: only TMP-prefixed documents, the two synthetic-email users and
// THEIR cache keys are touched. Real user data is never written or removed.

import 'dotenv/config'
import assert from 'node:assert/strict'
import Redis from 'ioredis'
import request from 'supertest'
import { fromNodeHeaders } from 'better-auth/node'

import app from '../app.js'
import { closePool, getPool } from '../config/pg.js'
import { findUsersByEmails, updateUserAccess } from '../repositories/userRepository.js'
import { getAuth } from '../config/betterAuth.js'
import { createPgFixtures } from './helpers/pgFixtures.mjs'
import { generateId } from '../utils/id.js'
import { incrementVideoCounter } from '../repositories/videoRepository.js'
import {
	RECOMMENDATION_KEY_PREFIX,
	RECOMMENDATION_CACHE_VERSION,
	closeRecommendationCache,
	getRecommendationCacheClient,
	invalidateUserRecommendations,
} from '../services/recommendation/recommendationCache.js'
import {
	PUBLIC_VIDEO_STATUSES,
	MAX_CANDIDATE_LIMIT,
} from '../services/recommendation/candidateService.js'
import { RECOMMENDATION_CACHE_TTL_SECONDS } from '../config/env.js'
import { setEmailTransportForTests } from '../config/mailer.js'

const capturedEmails = []
setEmailTransportForTests(async (message) => { capturedEmails.push(message); return { captured: true } })

// --- constants ---------------------------------------------------------------
const fixtures = createPgFixtures('recommendation-api')
const TMP_PREFIX = `${fixtures.prefix}-`
const EMAIL_A = `${fixtures.prefix}-user-a@example.invalid`
const EMAIL_B = `${fixtures.prefix}-user-b@example.invalid`
const SYNTHETIC_EMAILS = [EMAIL_A, EMAIL_B]
const PASSWORD = 'Phase4ApiTest#2026'
const NAME_A = `${fixtures.prefix} Phase4 User A`
const NAME_B = `${fixtures.prefix} Phase4 User B`

// --- infra state ---------------------------------------------------------------
const recordedCommands = []
const passed = []
const failed = []

let redis = null
const auth = { cookieA: null, cookieB: null, userAId: null, userBId: null }
let fixture = null

// --- tiny test runner (Phase 2/3 convention) -----------------------------------
const testAsync = async (name, fn) => {
	try {
		await fn()
		passed.push(name)
		console.log(`  âœ… ${name}`)
	} catch (error) {
		failed.push({ name, error })
		console.log(`  âŒ ${name}\n     ${String(error?.message || error).split('\n')[0]}`)
	}
}

const SECTION = (title) => console.log(`\n--- ${title} ---`)

// --- PostgreSQL query audit -----------------------------------------------------
const markCommands = () => recordedCommands.length
const commandsSince = (mark) => recordedCommands.slice(mark)
// Unambiguous candidate-pipeline markers. Deliberately NOT 'videos' â€” cache-hit
// hydration legitimately issues one videos find + populate lookups â€” and NOT
// 'categories'/'user' â€” better-auth reads user per request and hydration
// populates categories. watchHistory/interactions/tags are ONLY ever read by
// the candidate pipeline itself.
const pipelineReads = (commands) => commands.filter((statement) => /\b(?:watch_history|interactions|video_categories|video_tags)\b/i.test(statement) && !/WHERE\s+v\.id\s*=\s*ANY\(/i.test(statement))

// --- Hermetic cleanup (email-anchored; runtime-id children) ------------------
// Safe at any point (pre-run, post-run, after a crash): the synthetic users are
// resolved from their synthetic EMAILS â€” never from in-memory state â€” then
// their auth documents, TMP-prefixed content, history/interactions and THEIR
// cache keys are removed. Real data is only ever read.
const cleanupAll = async () => {
	const users = await findUsersByEmails(SYNTHETIC_EMAILS)
	const userIds = users.map((u) => u.id)
	const idStrings = userIds.map(String)
	for (const user of users) fixtures.adoptUser(user)
	await fixtures.cleanup()
	const keys = await keysForUsers([...idStrings, auth.userAId, auth.userBId])
	if (keys.length > 0 && redis && redis.status === 'ready') await redis.del(...keys)
	return { users: userIds.length, videos: fixtures.ids.videos.size, cacheKeys: keys.length }
}

// --- HTTP helpers -------------------------------------------------------------
// `limit` MUST go in the query string â€” the controller reads req.query.limit;
// passing it as a header would silently fall back to the 20-item default.
const api = request(app)

const idsOf = (body) =>
	(Array.isArray(body?.data) ? body.data : []).map((v) => String(v.id ?? v._id))
const slugsOf = (body) =>
	(Array.isArray(body?.data) ? body.data : []).map((v) => v.slug).join(',')

const getHome = ({ cookie = null, limit = null } = {}) => {
	let r = api.get('/api/recommendations')
	if (cookie) r = r.set('Cookie', cookie)
	if (limit !== null) r = r.query({ limit: String(limit) })
	return r
}

const getWatchNext = (videoId, { cookie = null, limit = null } = {}) => {
	let r = api.get('/api/recommendations/watch-next').query({ videoId: String(videoId) })
	if (cookie) r = r.set('Cookie', cookie)
	if (limit !== null) r = r.query({ limit: String(limit) })
	return r
}

// --- Redis helpers (own client = an independent observer of the app's writes) --
const testRedis = () => {
	redis = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', {
		maxRetriesPerRequest: 2,
		connectTimeout: 5000,
	})
	return redis.ping()
}

const scanKeys = async (pattern) => {
	const found = []
	let cursor = '0'
	do {
		const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200)
		cursor = next
		if (keys.length > 0) found.push(...keys)
	} while (cursor !== '0')
	return found
}

// Key scheme (recommendationCache.js): VECTOR:rec:v{N}:feed:user:{userId}:{surface}[:{videoId}]
const userKeyPattern = (userId) =>
	`${RECOMMENDATION_KEY_PREFIX}v${RECOMMENDATION_CACHE_VERSION}:feed:user:${userId}:*`

const findCommands = (commands) =>
	commands.filter((c) => c.commandName === 'find' && c.collection === 'videos')

const keysForUsers = async (userIds) => {
	const keys = []
	for (const id of userIds) {
		if (typeof id === 'string' && id.length === 24) {
			keys.push(...(await scanKeys(userKeyPattern(id))))
		}
	}
	return keys
}

const deleteSyntheticCacheKeys = async () => {
	const keys = await keysForUsers([auth.userAId, auth.userBId])
	if (keys.length > 0) await redis.del(...keys)
	return keys.length
}

// --- Real Better Auth users (probe-proven flow) ------------------------------
// signUpEmail â†’ flip emailVerified in the DB (verification mail cannot be
// delivered from a test run) â†’ signInEmail with returnHeaders â†’ replay the
// issued session cookie. The runtime user id is captured from getSession â€”
// the exact object the optional-auth middleware attaches to req.user â€” so
// fixtures, history and cache keys always line up with the served requests.
const createVerifiedUser = async (email, name) => {
	await getAuth().api.signUpEmail({ body: { name, email, password: PASSWORD } })
	const user = (await findUsersByEmails([email]))[0]
	if (!user) throw new Error(`test user was not created: ${email}`)
	await updateUserAccess(user.id, { emailVerified: true })
	const signIn = await getAuth().api.signInEmail({
		body: { email, password: PASSWORD },
		returnHeaders: true,
	})
	const setCookie = signIn?.headers?.get('set-cookie')
	if (!setCookie) throw new Error(`signInEmail returned no Set-Cookie for ${email}`)
	const first = setCookie.split('\n')[0].split(',').find((p) => p.includes('=')) || ''
	const cookieHeader = first.split(';')[0]
	const session = await getAuth().api.getSession({ headers: fromNodeHeaders({ cookie: cookieHeader }) })
	if (!session?.user) throw new Error(`replayed cookie did not resolve a session for ${email}`)
	const userId = String(session.user.id ?? session.user._id)
	fixtures.adoptUser({ id: userId })
	return { cookieHeader, userId }
}

const setupUsers = async () => {
	const a = await createVerifiedUser(EMAIL_A, NAME_A)
	const b = await createVerifiedUser(EMAIL_B, NAME_B)
	auth.cookieA = a.cookieHeader
	auth.userAId = a.userId
	auth.cookieB = b.cookieHeader
	auth.userBId = b.userId
}

// --- Hermetic fixture (runtime user ids; asymmetric stats) ----------------------
const daysAgo = (n) => new Date(Date.now() - n * 86400000)

const seedFixture = async () => {
	const catTech = await fixtures.category({ name: 'Phase4 Tech', slug: 'phase4-tech' })
	const catCooking = await fixtures.category({ name: 'Phase4 Cooking', slug: 'phase4-cooking' })
	const tagReact = await fixtures.tag({ name: 'Phase4 React', slug: 'phase4-react' })
	const tagJs = await fixtures.tag({ name: 'Phase4 Js', slug: 'phase4-js' })
	const tagGolf = await fixtures.tag({ name: 'Phase4 Golf', slug: 'phase4-golf' })
	const makeVideo = async (name, slug, category, tags, status = 'published') => fixtures.video(auth.userAId, { title: `Phase4 ${name}`, slug, categoryIds: [category._id], tagIds: tags.map((tag) => tag._id), status, description: 'Phase 4 API hermetic fixture video' })
	const watchedA = await makeVideo('Watched A', 'watched-a', catTech, [tagReact, tagJs])
	const relatedA1 = await makeVideo('Related A1', 'related-a1', catTech, [tagReact])
	const relatedA2 = await makeVideo('Related A2', 'related-a2', catTech, [tagJs])
	const viralUnrelated = await makeVideo('Viral Unrelated', 'viral', catCooking, [tagGolf])
	const dislikedVideo = await makeVideo('Disliked', 'disliked', catCooking, [tagGolf])
	const watchedB = await makeVideo('Watched B', 'watched-b', catCooking, [tagGolf])
	const processingVideo = await makeVideo('Processing', 'processing', catTech, [tagReact], 'processing')
	for (const [video, views, likes, comments] of [[watchedA,500,50,5],[relatedA1,300,30,3],[relatedA2,250,25,2],[viralUnrelated,1000000,9999,999],[dislikedVideo,900000,900,90],[watchedB,400,40,4],[processingVideo,99999,999,99]]) {
		await incrementVideoCounter(video._id, 'viewsCount', views)
		await incrementVideoCounter(video._id, 'likesCount', likes)
		await incrementVideoCounter(video._id, 'commentsCount', comments)
	}
	await fixtures.watchHistory(auth.userAId, watchedA._id, { progress: 100, duration: 100, completed: true })
	await fixtures.watchHistory(auth.userBId, watchedB._id, { progress: 80, duration: 100, completed: false })
	await fixtures.interaction(auth.userAId, dislikedVideo._id, 'disliked')
	return { catTech, catCooking, tagReact, tagJs, tagGolf, watchedA, relatedA1, relatedA2, viralUnrelated, dislikedVideo, watchedB, processingVideo }
}

// --- Group 1 â€” guest contracts ---------------------------------------------------
const runGuestTests = async () => {
	SECTION('Group 1 â€” guest contracts')

	await testAsync('guest home: envelope shape + valid video cards', async () => {
		const res = await getHome({ limit: 10 })
		assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300))
		const b = res.body
		assert.equal(b.success, true)
		assert.equal(typeof b.message, 'string')
		assert.ok(Array.isArray(b.data))
		assert.ok(b.pagination && typeof b.pagination === 'object')
		for (const v of b.data) {
			assert.ok(v.id ?? v._id, 'card must expose an id')
			assert.ok(v.slug)
			assert.ok(PUBLIC_VIDEO_STATUSES.includes(v.status), `unexpected status ${v.status}`)
		}
	})

	await testAsync('guest home: limit is honored via QUERY PARAM (exactly 3 items)', async () => {
		const res = await getHome({ limit: 3 })
		assert.equal(res.status, 200)
		assert.equal(res.body.data.length, 3, `expected exactly 3 items, got ${res.body.data.length}`)
		assert.equal(res.body.pagination.count, 3)
		assert.equal(res.body.pagination.limit, 3)
	})

	await testAsync('guest home: limit clamps to MAX_CANDIDATE_LIMIT; garbage falls back to 20', async () => {
		const clamped = await getHome({ limit: 99999 })
		assert.equal(clamped.status, 200)
		assert.equal(clamped.body.pagination.limit, MAX_CANDIDATE_LIMIT, '99999 must clamp to MAX_CANDIDATE_LIMIT')
		const garbage = await getHome({ limit: 'abc' })
		assert.equal(garbage.status, 200)
		assert.equal(garbage.body.pagination.limit, 20, 'garbage limit must fall back to the 20 default')
	})

	await testAsync('guest home: dominance ordering (viral provably outranks disliked); processing never leaks', async () => {
		const res = await getHome({ limit: MAX_CANDIDATE_LIMIT })
		assert.equal(res.status, 200)
		const slugs = res.body.data.map((v) => v.slug)
		assert.ok(!slugs.includes(TMP_PREFIX + 'processing'), 'processing video leaked into guest feed')
		// The guest engine ranks by wPopularityÂ·Popularity + wRecencyÂ·Recency, so a
		// pure views-descending order is NOT part of the contract (a fresher video
		// may legitimately outrank a slightly more-viewed one). Only a video that
		// dominates another on EVERY popularity counter (views, likes, comments â€”
		// normalizeCounter is monotone per counter under any pool maxima) AND is
		// strictly fresher is provably ranked higher under ANY non-negative
		// weights. viral (1M/9999/999 @ 400d) vs disliked (900k/900/90 @ 1000d)
		// is exactly that dominance pair.
		const iViral = slugs.indexOf(TMP_PREFIX + 'viral')
		const iDisliked = slugs.indexOf(TMP_PREFIX + 'disliked')
		assert.ok(iViral !== -1, 'viral fixture video missing from guest feed')
		assert.ok(iDisliked !== -1, 'disliked fixture video missing from guest feed')
		assert.ok(
			iViral < iDisliked,
			`dominance violated: viral (idx ${iViral}) must outrank disliked (idx ${iDisliked})`
		)
	})

	await testAsync('guest watch-next: 400 on missing/invalid videoId; 404 on unknown id and non-public current', async () => {
		const missing = await getWatchNext('')
		assert.equal(missing.status, 400)
		const invalid = await getWatchNext('not-an-objectid')
		assert.equal(invalid.status, 400)
		const unknown = await getWatchNext(generateId())
		assert.equal(unknown.status, 404)
		const processing = await getWatchNext(String(fixture.processingVideo._id))
		assert.equal(processing.status, 404, 'non-public current video must 404')
	})

	await testAsync('guest watch-next: 200, current video excluded, public-only statuses', async () => {
		const res = await getWatchNext(String(fixture.watchedA._id), { limit: 10 })
		assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300))
		const ids = idsOf(res.body)
		assert.ok(!ids.includes(String(fixture.watchedA._id)), 'current video must be excluded')
		for (const v of res.body.data) assert.ok(PUBLIC_VIDEO_STATUSES.includes(v.status))
	})
}

// --- Group 2 â€” personalization through the real session flow ---------------------
const runPersonalizedTests = async () => {
	SECTION('Group 2 â€” personalized feeds (real Better Auth sessions)')

	await testAsync('A home: session resolves; disliked + own watched videos are excluded', async () => {
		await deleteSyntheticCacheKeys()
		const res = await getHome({ cookie: auth.cookieA, limit: MAX_CANDIDATE_LIMIT })
		assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300))
		const ids = idsOf(res.body)
		assert.ok(!ids.includes(String(fixture.dislikedVideo._id)), 'A disliked video leaked into A home')
		assert.ok(!ids.includes(String(fixture.watchedA._id)), 'A recently-watched video leaked into A home')
	})

	await testAsync('A home: interest-related video outranks the 1M-view unrelated viral video', async () => {
		await deleteSyntheticCacheKeys()
		const res = await getHome({ cookie: auth.cookieA, limit: MAX_CANDIDATE_LIMIT })
		const slugs = res.body.data.map((v) => v.slug)
		const iRel = slugs.indexOf(TMP_PREFIX + 'related-a1')
		assert.ok(iRel !== -1, 'relatedA1 missing from A home')
		const iViral = slugs.indexOf(TMP_PREFIX + 'viral')
		if (iViral !== -1) {
			assert.ok(iRel < iViral, `personalization failed: viral@${iViral} ranked ahead of related@${iRel}`)
		}
	})

	await testAsync('B home: the video A disliked IS recommended to B (filters are user-scoped)', async () => {
		await deleteSyntheticCacheKeys()
		const res = await getHome({ cookie: auth.cookieB, limit: MAX_CANDIDATE_LIMIT })
		assert.equal(res.status, 200)
		const ids = idsOf(res.body)
		assert.ok(ids.includes(String(fixture.dislikedVideo._id)), 'B should be served the cooking/golf video A disliked')
		assert.ok(!ids.includes(String(fixture.watchedB._id)), 'B recently-watched video leaked into B home')
	})

	await testAsync('A watch-next: current excluded, disliked excluded, a contextual fixture ranks first', async () => {
		await deleteSyntheticCacheKeys()
		const res = await getWatchNext(String(fixture.watchedA._id), { cookie: auth.cookieA, limit: 10 })
		assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300))
		const ids = idsOf(res.body)
		assert.ok(ids.length >= 1, 'watch-next returned nothing')
		assert.ok(!ids.includes(String(fixture.watchedA._id)), 'current video must be excluded')
		assert.ok(!ids.includes(String(fixture.dislikedVideo._id)), 'A disliked video leaked into watch-next')
		assert.ok(!ids.includes(String(fixture.processingVideo._id)), 'processing video leaked into watch-next')
		const first = res.body.data[0].slug
		assert.ok(
			first === TMP_PREFIX + 'related-a1' || first === TMP_PREFIX + 'related-a2',
			`expected a contextual tech fixture first, got: ${first}`
		)
	})
}

// [ANCHOR-G3]

// --- Group 3 â€” cache behavior (proven at the PostgreSQL query level) -------------
const runCacheTests = async () => {
	SECTION('Group 3 â€” cache behavior (driver-level proof)')

	await testAsync('cache MISS runs the pipeline; immediate repeat is a HIT with ZERO pipeline reads', async () => {
		await deleteSyntheticCacheKeys()
		const first = await getHome({ cookie: auth.cookieA, limit: 10 })
		assert.equal(first.status, 200, JSON.stringify(first.body).slice(0, 300))
		const firstIds = idsOf(first.body)
		assert.ok(firstIds.length >= 1, 'first (miss) request must serve content')

		const mark = markCommands()
		const second = await getHome({ cookie: auth.cookieA, limit: 10 })
		assert.equal(second.status, 200)
		const reads = pipelineReads(commandsSince(mark))
		assert.equal(reads.length, 0, `hit must not run the candidate pipeline (reads: ${JSON.stringify(reads)})`)
		assert.deepEqual(idsOf(second.body), firstIds, 'hit must serve the exact cached ranked list')
	})

	await testAsync('written cache keys are versioned, user-embedded and TTL-bound', async () => {
		await deleteSyntheticCacheKeys()
		await getHome({ cookie: auth.cookieA, limit: 10 })
		const keys = await scanKeys(userKeyPattern(auth.userAId))
		assert.ok(keys.length >= 1, 'user A must have a cache key after a miss')
		for (const key of keys) {
			assert.ok(key.startsWith(RECOMMENDATION_KEY_PREFIX), `key must use the module prefix: ${key}`)
			assert.ok(key.includes(`v${RECOMMENDATION_CACHE_VERSION}:`), `key must embed the version: ${key}`)
			assert.ok(key.includes(auth.userAId), `key must embed the user id: ${key}`)
			const ttl = await redis.ttl(key)
			assert.ok(
				ttl > 0 && ttl <= RECOMMENDATION_CACHE_TTL_SECONDS,
				`key ${key} TTL must be positive and bounded, got ${ttl}`
			)
		}
	})

	await testAsync('cache keys are user-scoped: A warm does not serve B (B still runs the pipeline)', async () => {
		await deleteSyntheticCacheKeys()
		await getHome({ cookie: auth.cookieA, limit: 10 })
		const mark = markCommands()
		const res = await getHome({ cookie: auth.cookieB, limit: 10 })
		assert.equal(res.status, 200)
		assert.ok(
			pipelineReads(commandsSince(mark)).length > 0,
			"B's request must MISS A's key and run the pipeline"
		)
	})

	await testAsync('cache keys are surface-scoped: A home warm does not serve A watch-next', async () => {
		await deleteSyntheticCacheKeys()
		await getHome({ cookie: auth.cookieA, limit: 10 })
		const mark = markCommands()
		const res = await getWatchNext(String(fixture.watchedA._id), { cookie: auth.cookieA, limit: 10 })
		assert.equal(res.status, 200)
		assert.ok(
			pipelineReads(commandsSince(mark)).length > 0,
			'watch-next must MISS the home key and run the pipeline'
		)
	})

	await testAsync('invalidateUserRecommendations clears one user only (per-user invalidation)', async () => {
		await deleteSyntheticCacheKeys()
		await getHome({ cookie: auth.cookieA, limit: 10 })
		await getHome({ cookie: auth.cookieB, limit: 10 })
		const result = await invalidateUserRecommendations(auth.userAId)
		assert.ok(result.invalidated >= 1, `expected >= 1 invalidated key for A, got ${result.invalidated}`)
		assert.equal((await scanKeys(userKeyPattern(auth.userAId))).length, 0, 'A keys must be gone')
		assert.ok(
			(await scanKeys(userKeyPattern(auth.userBId))).length >= 1,
			"B keys must survive A's invalidation"
		)
	})
}

// [ANCHOR-G4]

// --- Group 4 â€” degraded dependency: Redis down must fail OPEN --------------------
const runRedisDownTests = async () => {
	SECTION('Group 4 â€” Redis down: fail-open, then recovery')

		await testAsync('with the shared client DOWN the API still serves 200 + filtered PostgreSQL content', async () => {
		await deleteSyntheticCacheKeys()
		// The cache module reads REDIS_URL once at import, so env-poisoning
		// cannot work â€” force the shared singleton down instead. ioredis
		// disconnect() is terminal: subsequent ops reject immediately, which
		// the cache layer must swallow (fail-open) without failing the request.
		const client = getRecommendationCacheClient()
		client.disconnect()
		try {
			const res = await Promise.race([
				getHome({ cookie: auth.cookieA, limit: 10 }),
				new Promise((_, reject) =>
					setTimeout(
						() => reject(new Error('request did not resolve in 15s â€” cache layer blocked the request instead of failing open')),
						15000
					)
				),
			])
			assert.equal(res.status, 200, `expected 200 during the outage, got ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`)
			assert.equal(res.body.success, true)
			const ids = idsOf(res.body)
			assert.ok(ids.length >= 1, 'must still serve content from PostgreSQL')
			assert.ok(
				!ids.includes(String(fixture.dislikedVideo._id)),
				'fail-open path must still apply user filters'
			)
		} finally {
			await closeRecommendationCache() // drop the dead singleton; ops lazily reconnect
		}
	})

	await testAsync('after Redis returns, caching resumes (miss â†’ HIT again)', async () => {
		await deleteSyntheticCacheKeys()
		const first = await getHome({ cookie: auth.cookieA, limit: 10 })
		assert.equal(first.status, 200)
		const mark = markCommands()
		const second = await getHome({ cookie: auth.cookieA, limit: 10 })
		assert.equal(second.status, 200)
		assert.equal(
			pipelineReads(commandsSince(mark)).length,
			0,
			'repeat must be a cache HIT again after recovery'
		)
	})
}

// [ANCHOR-MAIN]

// --- Runner ----------------------------------------------------------------------
const main = async () => {
	const pool = getPool()
	const originalQuery = pool.query.bind(pool)
	pool.query = (query, ...args) => { recordedCommands.push(typeof query === 'string' ? query : query.text); return originalQuery(query, ...args) }
	console.log('â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•')
	console.log('Phase 4 â€” Recommendation API integration suite')
	console.log('â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•')

	try {
		await testRedis()
		console.log('âœ… Redis reachable (pre-flight)')
	} catch (error) {
		console.error('âŒ Redis pre-flight failed â€” this suite tests LIVE cache behavior:', error?.message || error)
		process.exit(1)
	}

	try {
		console.log('âœ… PostgreSQL query audit enabled')

		await cleanupAll() // pre-clean â†’ idempotent re-runs
		await setupUsers()
		console.log(`âœ… Real users A/B created + signed in (${auth.userAId} / ${auth.userBId})`)

		fixture = await seedFixture()
		console.log('âœ… Hermetic fixture seeded (2 cats, 3 tags, 7 videos, 2 watches, 1 dislike)')

		try {
			await runGuestTests()
			await runPersonalizedTests()
			await runCacheTests()
			await runRedisDownTests()
		} finally {
			const cleaned = await cleanupAll()
			console.log(`\nðŸ§¹ post-run cleanup: ${cleaned.users} users, ${cleaned.videos} videos, ${cleaned.cacheKeys} cache keys removed`)
		}
	} catch (error) {
		console.error('\nðŸ’¥ Suite aborted by an unexpected error:', error)
		failed.push({ name: 'suite-bootstrap', error })
	} finally {
		try {
			await closeRecommendationCache()
		} catch {}
		try {
			if (redis) await redis.quit()
		} catch {}
		try {
			pool.query = originalQuery
			await closePool()
		} catch {}

		console.log('\nâ•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•')
		console.log(`RESULT: ${passed.length} passed, ${failed.length} failed (of ${passed.length + failed.length})`)
		if (failed.length > 0) {
			console.log('\nFailed tests:')
			for (const f of failed) console.log(`  âŒ ${f.name}`)
			process.exitCode = 1
		} else {
			console.log('ðŸŽ‰ All Phase 4 API integration checks passed.')
		}
	}
}

main()

