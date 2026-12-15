// Milestone 2 — Recommendation observability suite (REAL end-to-end).
//
// WHAT THIS PROVES (through the real Express app — no mocks, no stubs):
//   Group 0  logger unit contracts: id sanitization, fail-safe emission,
//            key=value field format (empty/null/undefined fields dropped)
//   Group 1  guest home: ONE structured completion line per request with
//            surface=home, auth=guest, cache=BYPASS, results, duration, and
//            the client-supplied ?reqId= correlation id passed through
//   Group 2  request-id sanitization: hostile reqId values never reach the
//            log — the server generates a fresh rec-* id instead
//   Group 3  authenticated home: MISS then HIT, auth=authenticated, unique
//            server-generated ids, results count === response data length
//   Group 4  watch-next: surface=watch-next with the public video id logged
//   Group 5  degraded Redis: cache=MISS + redis=unavailable while the API
//            still serves 200 (fail-open), then recovery (MISS → HIT again)
//   Group 6  a THROWING console.log can never break a recommendation request
//
// Assertions are STRUCTURED-FIELD based (parsed key=value fields), never
// exact-string matches — the log line may gain fields without breaking this
// suite. Hermetic: only TMP-prefixed documents and the one synthetic-email
// user are touched; real data is never written or removed.

import 'dotenv/config'
import assert from 'node:assert/strict'
import Redis from 'ioredis'
import request from 'supertest'
import { fromNodeHeaders } from 'better-auth/node'
import { setEmailTransportForTests } from '../config/mailer.js'

import app from '../app.js'
import { closePool } from '../config/pg.js'
import { findUsersByEmails, updateUserAccess } from '../repositories/userRepository.js'
import { getAuth } from '../config/betterAuth.js'
import { createPgFixtures } from './helpers/pgFixtures.mjs'
import { incrementVideoCounter } from '../repositories/videoRepository.js'
import {
	RECOMMENDATION_KEY_PREFIX,
	RECOMMENDATION_CACHE_VERSION,
	closeRecommendationCache,
	getRecommendationCacheClient,
	invalidateUserRecommendations,
} from '../services/recommendation/recommendationCache.js'
import {
	logRecommendationRequest,
	newRecommendationRequestId,
	resolveRecommendationRequestId,
} from '../utils/recommendationLogger.js'

const capturedEmails = []
setEmailTransportForTests(async (message) => { capturedEmails.push(message); return { captured: true } })

// --- constants ---------------------------------------------------------------
const fixtures = createPgFixtures('recommendation-observability')
const TMP_PREFIX = `${fixtures.prefix}-`
const EMAIL_A = `${fixtures.prefix}-user-a@example.invalid`
const SYNTHETIC_EMAILS = [EMAIL_A]
const PASSWORD = 'RecObsTest#2026'
const NAME_A = `${fixtures.prefix} RecObs User A`

// --- infra state ---------------------------------------------------------------
const passed = []
const failed = []

let redis = null
const auth = { cookieA: null, userAId: null }
let fixture = null

// --- tiny test runner (Phase 2/3 convention) -----------------------------------
const testAsync = async (name, fn) => {
	try {
		await fn()
		passed.push(name)
		console.log(`  ✅ ${name}`)
	} catch (error) {
		failed.push({ name, error })
		console.log(`  ❌ ${name}\n     ${String(error?.message || error).split('\n')[0]}`)
	}
}

const SECTION = (title) => console.log(`\n--- ${title} ---`)

// --- console capture -------------------------------------------------------------
// Swaps console.log for the duration of ONE awaited call; every line printed
// by the app during the request is captured. Never throws (restored in finally).
const captureLogs = async (fn) => {
	const lines = []
	const original = console.log
	console.log = (...args) => {
		lines.push(args.map((a) => String(a)).join(' '))
	}
	try {
		return { result: await fn(), lines }
	} finally {
		console.log = original
	}
}

// Parses '[RECOMMENDATION] key=value key=value' lines into field objects.
// Structured fields only — the suite asserts on FIELDS, never exact strings.
const recEvents = (lines) =>
	lines
		.filter((line) => line.startsWith('[RECOMMENDATION]'))
		.map((line) => {
			const fields = {}
			for (const part of line.replace('[RECOMMENDATION]', '').trim().split(/\s+/)) {
				const idx = part.indexOf('=')
				if (idx > 0) fields[part.slice(0, idx)] = part.slice(idx + 1)
			}
			return fields
		})

const DURATION_RE = /^\d+ms$/
const REQUEST_ID_RE = /^rec-[A-Za-z0-9-]{1,64}$/

// --- HTTP helpers ---------------------------------------------------------------
const api = request(app)

const idsOf = (body) =>
	(Array.isArray(body?.data) ? body.data : []).map((v) => String(v.id ?? v._id))

const getHome = ({ cookie = null, limit = null, reqId = null } = {}) => {
	let r = api.get('/api/recommendations')
	if (cookie) r = r.set('Cookie', cookie)
	if (limit !== null) r = r.query({ limit: String(limit) })
	if (reqId !== null) r = r.query({ reqId })
	return r
}

const getWatchNext = (videoId, { cookie = null, limit = null, reqId = null } = {}) => {
	let r = api.get('/api/recommendations/watch-next').query({ videoId: String(videoId) })
	if (cookie) r = r.set('Cookie', cookie)
	if (limit !== null) r = r.query({ limit: String(limit) })
	if (reqId !== null) r = r.query({ reqId })
	return r
}

// --- Redis observer (independent client for cleanup scans) -----------------------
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

const userKeyPattern = (userId) =>
	`${RECOMMENDATION_KEY_PREFIX}v${RECOMMENDATION_CACHE_VERSION}:feed:user:${userId}:*`

// --- Real Better Auth user (probe-proven flow, mirrors Phase 4) ------------------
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

// --- Hermetic fixture ------------------------------------------------------------
const daysAgo = (n) => new Date(Date.now() - n * 86400000)

const seedFixture = async () => {
	const catTech = await fixtures.category({ name: 'RecObs Tech', slug: `${TMP_PREFIX}tech` })
	const tagReact = await fixtures.tag({ name: 'RecObs React', slug: `${TMP_PREFIX}react` })
	// Five public videos with distinct stats so every feed request has content.
	const videos = []
	for (let i = 1; i <= 5; i += 1) {
		const video = await fixtures.video(auth.userAId, { title: `RecObs A${i}`, slug: `${TMP_PREFIX}a${i}`, description: 'Milestone 2 observability fixture video', categoryIds: [catTech._id], tagIds: [tagReact._id] })
		await incrementVideoCounter(video._id, 'viewsCount', (6 - i) * 100)
		await incrementVideoCounter(video._id, 'likesCount', (6 - i) * 10)
		await incrementVideoCounter(video._id, 'commentsCount', 6 - i)
		videos.push(video)
	}
	return { catTech, tagReact, videos }
}

// --- Hermetic cleanup (email-anchored) -------------------------------------------
const cleanupAll = async () => {
	const users = await findUsersByEmails(SYNTHETIC_EMAILS)
	const userIds = users.map((u) => u.id)
	for (const user of users) fixtures.adoptUser(user)
	await fixtures.cleanup()
	if (userIds.length > 0 && redis && redis.status === 'ready') {
		const keys = await scanKeys(userKeyPattern(String(userIds[0])))
		if (keys.length > 0) await redis.del(...keys)
	}
	return { users: userIds.length }
}

// --- Group 0 — logger unit contracts ---------------------------------------------
const runLoggerUnitTests = async () => {
	SECTION('Group 0 — logger unit contracts (id sanitization, fail-safe format)')

	await testAsync('newRecommendationRequestId produces rec-* ids', () => {
		const id = newRecommendationRequestId()
		assert.match(id, REQUEST_ID_RE, `generated id must match rec-* shape: ${id}`)
	})

	await testAsync('resolveRecommendationRequestId accepts safe client ids verbatim', () => {
		assert.equal(resolveRecommendationRequestId('rec-guestcase1'), 'rec-guestcase1')
		assert.equal(resolveRecommendationRequestId('abc-DEF-123'), 'abc-DEF-123')
	})

	await testAsync('resolveRecommendationRequestId sanitizes hostile ids to fresh rec-* ids', () => {
		for (const hostile of ['bad id', 'x'.repeat(65), 'id;drop', 'id\there', '']) {
			assert.match(
				resolveRecommendationRequestId(hostile),
				REQUEST_ID_RE,
				`hostile id ${JSON.stringify(hostile)} must be replaced by a rec-* id`
			)
		}
		assert.ok(resolveRecommendationRequestId(undefined).startsWith('rec-'))
	})

	await testAsync('logRecommendationRequest emits key=value fields, dropping empty values', () => {
		const lines = []
		const original = console.log
		console.log = (...args) => lines.push(args.join(' '))
		try {
			logRecommendationRequest({
				request: 'rec-unit',
				surface: 'home',
				empty: '',
				nil: null,
				undef: undefined,
				results: 0,
			})
		} finally {
			console.log = original
		}
		assert.equal(lines.length, 1, 'exactly one line must be emitted')
		assert.equal(
			lines[0],
			'[RECOMMENDATION] request=rec-unit surface=home results=0',
			'fields must render as key=value with empty values dropped'
		)
	})

	await testAsync('logRecommendationRequest never throws even when console.log throws', () => {
		const original = console.log
		console.log = () => {
			throw new Error('console is broken')
		}
		try {
			logRecommendationRequest({ request: 'rec-unit', surface: 'home' })
		} finally {
			console.log = original
		}
	})
}

// --- Group 1 — guest home ----------------------------------------------------------
const runGuestTests = async () => {
	SECTION('Group 1 — guest home: one structured line, client reqId passthrough')

	await testAsync('guest home: surface/auth/cache/results/duration/request all present', async () => {
		const { result: res, lines } = await captureLogs(() => getHome({ reqId: 'rec-guestcase1', limit: 10 }))
		assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300))
		const events = recEvents(lines)
		assert.equal(events.length, 1, `exactly one [RECOMMENDATION] line expected, got ${events.length}: ${JSON.stringify(events)}`)
		const e = events[0]
		assert.equal(e.surface, 'home')
		assert.equal(e.auth, 'guest', 'guest must be logged as auth=guest (no ids, ever)')
		assert.equal(e.cache, 'BYPASS', 'guests bypass the user-keyed cache')
		assert.equal(e.request, 'rec-guestcase1', 'client-supplied reqId must flow through for correlation')
		assert.match(e.duration, DURATION_RE)
		assert.equal(Number(e.results), res.body.data.length, 'logged results must equal the response count')
		assert.ok(Number(e.results) >= 1, 'guest feed must serve content')
		assert.equal(e.redis, undefined, 'no redis field on a healthy request')
		assert.equal(e.status, undefined, 'no failed status on a successful request')
		assert.equal(e.error, undefined, 'no error field on a successful request')
	})

	await testAsync('guest home: hostile reqId never reaches the log (server id instead)', async () => {
		const { result: res, lines } = await captureLogs(() => getHome({ reqId: 'bad id<script>', limit: 10 }))
		assert.equal(res.status, 200)
		const events = recEvents(lines)
		assert.equal(events.length, 1)
		assert.match(events[0].request, REQUEST_ID_RE, 'hostile reqId must be replaced by a server-generated rec-* id')
		assert.notEqual(events[0].request, 'bad id<script>')
	})
}

// --- Group 2 — authenticated home: MISS → HIT --------------------------------------
const runAuthenticatedTests = async () => {
	SECTION('Group 2 — authenticated home: MISS then HIT with unique ids')

	await testAsync('authenticated home: MISS logs auth=authenticated cache=MISS, then repeat is HIT', async () => {
		await invalidateUserRecommendations(auth.userAId)

		const first = await captureLogs(() => getHome({ cookie: auth.cookieA, limit: 10 }))
		assert.equal(first.result.status, 200, JSON.stringify(first.result.body).slice(0, 300))
		const firstEvents = recEvents(first.lines)
		assert.equal(firstEvents.length, 1, `exactly one completion line expected, got ${JSON.stringify(firstEvents)}`)
		const e1 = firstEvents[0]
		assert.equal(e1.auth, 'authenticated')
		assert.equal(e1.cache, 'MISS', 'freshly invalidated user must MISS')
		assert.equal(e1.surface, 'home')
		assert.match(e1.request, REQUEST_ID_RE)
		assert.equal(Number(e1.results), first.result.body.data.length)
		assert.ok(Number(e1.results) >= 1)
		assert.match(e1.duration, DURATION_RE)
		assert.equal(e1.redis, undefined, 'healthy Redis must not log a degradation field')

		const second = await captureLogs(() => getHome({ cookie: auth.cookieA, limit: 10 }))
		assert.equal(second.result.status, 200)
		const secondEvents = recEvents(second.lines)
		assert.equal(secondEvents.length, 1)
		const e2 = secondEvents[0]
		assert.equal(e2.cache, 'HIT', 'immediate repeat must be logged as a HIT')
		assert.equal(e2.results, e1.results, 'HIT must serve the same result count as the MISS')
		assert.equal(e2.auth, 'authenticated')
		assert.notEqual(e2.request, e1.request, 'each request gets its own correlation id')
	})
}

// --- Group 3 — watch-next ------------------------------------------------------------
const runWatchNextTests = async () => {
	SECTION('Group 3 — watch-next: surface + public video id in the log')

	await testAsync('authenticated watch-next logs surface=watch-next with video=<id>', async () => {
		await invalidateUserRecommendations(auth.userAId)
		const currentVideoId = String(fixture.videos[0]._id)
		const { result: res, lines } = await captureLogs(() =>
			getWatchNext(currentVideoId, { cookie: auth.cookieA, limit: 10, reqId: 'rec-wn-1' })
		)
		assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300))
		const events = recEvents(lines)
		assert.equal(events.length, 1, `exactly one completion line expected, got ${JSON.stringify(events)}`)
		const e = events[0]
		assert.equal(e.surface, 'watch-next')
		assert.equal(e.video, currentVideoId, 'the public current-video id must be logged')
		assert.equal(e.request, 'rec-wn-1')
		assert.equal(e.auth, 'authenticated')
		assert.equal(e.cache, 'MISS', 'freshly invalidated watch-next key must MISS')
		assert.ok(!idsOf(res.body).includes(currentVideoId), 'current video must stay excluded from results')
		assert.match(e.duration, DURATION_RE)
	})
}

// --- Group 4 — degraded Redis ---------------------------------------------------------
const runRedisDownTests = async () => {
	SECTION('Group 4 — degraded Redis: redis=unavailable while failing open')

	await testAsync('Redis down: API serves 200 and logs cache=MISS + redis=unavailable', async () => {
		await invalidateUserRecommendations(auth.userAId)
		// Proven pattern (Phase 4 Group 4): disconnect() is terminal — ops
		// reject immediately and the cache layer must fail open.
		const client = getRecommendationCacheClient()
		client.disconnect()
		try {
			const { result: res, lines } = await captureLogs(() =>
				Promise.race([
					getHome({ cookie: auth.cookieA, limit: 10 }),
					new Promise((_, reject) =>
						setTimeout(
							() => reject(new Error('request did not resolve in 15s — cache layer blocked the request instead of failing open')),
							15000
						)
					),
				])
			)
			assert.equal(res.status, 200, `expected 200 during the outage, got ${res.status}`)
			assert.equal(res.body.success, true)
			assert.ok(idsOf(res.body).length >= 1, 'must still serve content from Mongo')
			const events = recEvents(lines)
			assert.equal(events.length, 1)
			const e = events[0]
			assert.equal(e.cache, 'MISS', 'degraded read must surface as a MISS')
			assert.equal(e.redis, 'unavailable', 'degradation must be visible in the request log')
			assert.equal(e.auth, 'authenticated')
			assert.ok(Number(e.results) >= 1)
		} finally {
			await closeRecommendationCache() // drop the dead singleton; ops lazily reconnect
		}
	})

	await testAsync('after Redis returns: recovery logs plain MISS, repeat logs HIT (no redis field)', async () => {
		await invalidateUserRecommendations(auth.userAId)
		const first = await captureLogs(() => getHome({ cookie: auth.cookieA, limit: 10 }))
		assert.equal(first.result.status, 200)
		const e1 = recEvents(first.lines)[0]
		assert.equal(e1.cache, 'MISS')
		assert.equal(e1.redis, undefined, 'recovered request must not log a degradation field')

		const second = await captureLogs(() => getHome({ cookie: auth.cookieA, limit: 10 }))
		assert.equal(second.result.status, 200)
		const e2 = recEvents(second.lines)[0]
		assert.equal(e2.cache, 'HIT', 'caching must resume after recovery')
		assert.equal(e2.redis, undefined)
	})
}

// --- Group 5 — observability can never break serving -----------------------------------
const runResilienceTests = async () => {
	SECTION('Group 5 — a throwing console.log can never break a recommendation request')

	await testAsync('with console.log broken, the request still serves 200 with content', async () => {
		const original = console.log
		console.log = () => {
			throw new Error('console is broken')
		}
		let res
		try {
			res = await getHome({ cookie: auth.cookieA, limit: 10 })
		} finally {
			console.log = original
		}
		assert.equal(res.status, 200, 'logging failure must not change the response status')
		assert.equal(res.body.success, true)
		assert.ok(idsOf(res.body).length >= 1, 'logging failure must not change the payload')
	})
}

// --- Runner --------------------------------------------------------------------------
const main = async () => {
	console.log('════════════════════════════════════════════════════════')
	console.log('Milestone 2 — Recommendation observability suite')
	console.log('════════════════════════════════════════════════════════')

	try {
		await testRedis()
		console.log('✅ Redis reachable (pre-flight)')
	} catch (error) {
		console.error('❌ Redis pre-flight failed — this suite tests LIVE cache behavior:', error?.message || error)
		process.exit(1)
	}

	try {
		console.log('✅ PostgreSQL-backed test infrastructure ready')
		await cleanupAll()
		const a = await createVerifiedUser(EMAIL_A, NAME_A)
		auth.cookieA = a.cookieHeader
		auth.userAId = a.userId
		fixture = await seedFixture()
		console.log(`✅ Hermetic fixture ready (user A: ${auth.userAId}, ${fixture.videos.length} public videos)`)

		await runLoggerUnitTests()
		await runGuestTests()
		await runAuthenticatedTests()
		await runWatchNextTests()
		await runRedisDownTests()
		await runResilienceTests()
	} catch (error) {
		console.error('❌ Suite aborted:', error?.stack || error?.message || error)
		failed.push({ name: 'suite setup/teardown', error })
	} finally {
		try {
			await cleanupAll()
		} catch (error) {
			console.error('⚠️ cleanup error:', error?.message || error)
			failed.push({ name: 'fixture cleanup', error })
		}
		try {
			await closeRecommendationCache()
		} catch {}
		try {
			if (redis) await redis.quit()
		} catch {}
		try { await closePool() } catch {}
	}

	console.log('\n════════════════════════════════════════════════════════')
	console.log(`Observability suite: ${passed.length} passed, ${failed.length} failed`)
	if (failed.length > 0) {
		for (const f of failed) {
			console.log(`   ❌ ${f.name}: ${String(f.error?.message || f.error).split('\n')[0]}`)
		}
		process.exit(1)
	}
	console.log('All observability assertions passed.')
	process.exit(0)
}

main()
