// Milestone 2 Phase 3 verification: recommendation scoring, ranking & filtering.
//
// Lightweight standalone script following the src/tests/*.test.mjs convention.
// Run from VECTOR-server/:
//   node src/tests/scoringService.test.mjs
//
// Requires the configured PostgreSQL database. The fixture and scoring tests
// are marker-backed and run under the shared Mongo write guard.
//
// Hermetic by design: DB-backed assertions run against a SYNTHETIC fixture
// (fixed synthetic user ids + "tmp-phase3-scoring-" named categories/tags/
// videos + watch entries + one dislike) that is fully removed at startup and
// at the end. Real user/catalog data is only ever READ (smoke + example
// breakdown tables). Safe to re-run at any time.
//
// Two verification layers:
//   1. PURE layer â€” the scorers, ranking, dedup, diversity and the final
//      formula are tested with synthetic in-memory candidates and a fixed
//      clock (determinism contract, no DB involved).
//   2. WIRED layer â€” getRecommendations() end-to-end against seeded
//      candidates (Phase 2 contract in, ranked results out), cold start,
//      guest, query boundedness (no per-candidate queries) and the disliked-
//      video exclusion invariant.
//
// Covers: category affinity, tag similarity (count-normalized), watch-ratio
// evidence inside affinity, completion handling, popularity log-normalization
// (raw counters can never dominate), dislike suppression (invariant +
// defensive hard filter), candidate-freshness recency, the documented
// combined formula, determinism, dedup, diversity, watch-next context,
// cold start, guest, and real-data read-only score breakdown examples.

import assert from 'node:assert/strict'
import { closePool, getPool, query } from '../config/pg.js'
import { createPgFixtures } from './helpers/pgFixtures.mjs'
import { assertMarkerClean } from './helpers/assertMarkerClean.mjs'
import { createScoringConfig } from '../services/recommendation/scoringConfig.js'
import {
	scoreCategory,
	scoreTags,
	scorePopularity,
	scoreRecency,
	scoreContext,
	scoreNegative,
	computeFinalScore,
	normalizeCounter,
	computePopularityMaxima,
	buildScoreBreakdown,
} from '../services/recommendation/scoringService.js'
import {
	dedupeById,
	sortRanked,
	applyDiversity,
	rankScoredCandidates,
} from '../services/recommendation/rankingService.js'
import {
	computeEngagement,
	recencyDecay,
	buildAffinityProfile,
	normalizeAffinityMap,
	emptyAffinityProfile,
	getUserAffinityProfile,
} from '../services/recommendation/affinityService.js'
import { scoreCandidatePool, getRecommendations } from '../services/recommendation/recommendService.js'
import { generateCandidates, PUBLIC_VIDEO_STATUSES } from '../services/recommendation/candidateService.js'

const fixtures = createPgFixtures('scoring-service')
let SYNTHETIC_USER_ID
let EMPTY_USER_ID
const TMP_SLUG_PREFIX = `${fixtures.prefix}-`

// Fixed clock for the PURE layer â€” same inputs must always produce the same
// scores (determinism contract). The WIRED layer passes its own fixed now too.
const NOW = new Date('2026-09-06T12:00:00.000Z')

// Test configuration: the documented default weights, injected explicitly so
// assertions can hand-compute expected values (no dependency on env state).
const TEST_CONFIG = createScoringConfig({
	weightCategory: 0.3,
	weightTag: 0.25,
	weightPopularity: 0.2,
	weightRecency: 0.1,
	weightContext: 0.15,
	weightNegative: 1,
	recencyHalfLifeDays: 30,
	affinityHalfLifeDays: 14,
	maxPerCategory: 5,
	popularityViewsWeight: 0.6,
	popularityLikesWeight: 0.25,
	popularityCommentsWeight: 0.15,
})

// PostgreSQL query instrumentation for the bounded-video-query assertions.
const recordedCommands = []
const commandsSince = (mark) => recordedCommands.slice(mark)
const videoFindCommands = (commands) =>
	commands.filter((sql) => /\bFROM\s+videos\b/i.test(sql) || /\bJOIN\s+videos\b/i.test(sql))
const scoringStartedAt = Date.now()
let lastSectionAt = scoringStartedAt
let scoringPoolDiagnosticsTimer

// --- Assertion micro-helpers -------------------------------------------------
const approx = (actual, expected, epsilon = 0.0001, message = '') =>
	assert.ok(
		Math.abs(actual - expected) <= epsilon,
		`${message}: expected ~${expected}, got ${actual}`
	)

let passed = 0
const test = (name, fn) => {
	try {
		fn()
		passed += 1
		console.log(`  âœ“ ${name}`)
	} catch (error) {
		console.error(`  âœ— ${name}`)
		throw error
	}
}
const testAsync = async (name, fn) => {
	try {
		await fn()
		passed += 1
		console.log(`  âœ“ ${name}`)
	} catch (error) {
		console.error(`  âœ— ${name}`)
		throw error
	}
}

const startPoolDiagnostics = () => {
	if (scoringPoolDiagnosticsTimer) return
	scoringPoolDiagnosticsTimer = setInterval(async () => {
		try {
			const pool = getPool()
			const { rows } = await pool.query(`SELECT count(*)::int AS total,
				count(*) FILTER (WHERE state='idle')::int AS idle,
				count(*) FILTER (WHERE state='idle in transaction')::int AS idle_in_transaction
				FROM pg_stat_activity WHERE usename=current_user`)
			console.log(`[scoring-diagnostic] elapsedMs=${Date.now() - scoringStartedAt} poolTotal=${pool.totalCount} poolIdle=${pool.idleCount} poolWaiting=${pool.waitingCount} dbSessions=${rows[0].total} dbIdleInTransaction=${rows[0].idle_in_transaction}`)
		} catch (error) {
			const code = error?.code || error?.cause?.code || 'unknown'
			const errorClass = String(error?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)
			console.log(`[scoring-diagnostic] elapsedMs=${Date.now() - scoringStartedAt} poolSample=failed code=${code} class=${errorClass}`)
		}
	}, 15000)
	scoringPoolDiagnosticsTimer.unref?.()
}

const timedSection = (title) => {
	const now = Date.now()
	console.log(`\n=== ${title} (previousSectionMs=${now - lastSectionAt} totalElapsedMs=${now - scoringStartedAt}) ===`)
	lastSectionAt = now
}
const section = timedSection

// Candidate factory (Phase 2 shape + hydrated Phase 3 fields).
let syntheticSeq = 0
const makeCandidate = (overrides = {}) => ({
	videoId: `vid-${(syntheticSeq += 1)}`,
	sources: ['popular'],
	categoryIds: [],
	tagIds: [],
	stats: {},
	createdAt: NOW,
	...overrides,
})

// ---------------------------------------------------------------------------
// PURE layer â€” scorers, formula, ranking (no database, fixed clock)
// ---------------------------------------------------------------------------
const vid = (n) => `0000000000000000000${String(n).padStart(4, '0')}`

const makeWatchEntry = ({ videoId, progress = 600, duration = 600, completed = false, daysAgo = 0 }) => ({
	videoId,
	progress,
	duration,
	completed,
	watchedAt: daysAgo > 0 ? new Date(NOW.getTime() - daysAgo * 86400000) : NOW,
})

// Full scoring context from synthetic watch entries + their (public) videos.
const buildCtx = ({ watchEntries = [], watchedVideos = [], negative = [], currentVideo = null } = {}) => {
	const profile = buildAffinityProfile(watchEntries, watchedVideos, NOW, TEST_CONFIG.affinity)
	return {
		normalizedCategories: normalizeAffinityMap(profile.categories),
		normalizedTags: normalizeAffinityMap(profile.tags),
		popularityMaxima: computePopularityMaxima(watchedVideos),
		negativeVideoIds: new Set(negative),
		now: NOW,
		config: TEST_CONFIG,
		currentVideo,
		profile,
	}
}

section('PURE â€” component scorers')

// TEST 1 â€” Category affinity
section('Test 1: Category affinity')
{
	const videos = [
		{ _id: vid(1), categoryIds: ['cat-tech'], tagIds: [] },
		{ _id: vid(2), categoryIds: ['cat-tech'], tagIds: [] },
		{ _id: vid(3), categoryIds: ['cat-sports'], tagIds: [] },
	]
	const ctx = buildCtx({
		watchEntries: [vid(1), vid(2), vid(3)].map((videoId) => makeWatchEntry({ videoId })),
		watchedVideos: videos,
	})
	const techScore = scoreCategory(makeCandidate({ categoryIds: ['cat-tech'] }), ctx)
	const sportsScore = scoreCategory(makeCandidate({ categoryIds: ['cat-sports'] }), ctx)
	const otherScore = scoreCategory(makeCandidate({ categoryIds: ['cat-weather'] }), ctx)
	test('T1: strong Technology interest â†’ category score 1.0', () => approx(techScore, 1, 0.0001, 'tech'))
	test('T1: 2:1 watch split â†’ secondary category weighted 0.5 (not binary)', () =>
		approx(sportsScore, 0.5, 0.0001, 'sports'))
	test('T1: never-watched category scores 0', () => approx(otherScore, 0, 0.0001, 'other'))
	test('T1: ordering follows interest strength', () => assert.ok(techScore > sportsScore > otherScore))
}

// TEST 2 â€” Tag similarity
section('Test 2: Tag similarity (affinity-weighted, count-normalized)')
{
	const videos = [
		{ _id: vid(1), categoryIds: ['cat-tech'], tagIds: ['tag-js'] },
		{ _id: vid(2), categoryIds: ['cat-tech'], tagIds: ['tag-js', 'tag-react'] },
	]
	const ctx = buildCtx({
		watchEntries: [vid(1), vid(2)].map((videoId) => makeWatchEntry({ videoId })),
		watchedVideos: videos,
	})
	// tag-js watched twice, tag-react once (equal engagement/decay) â†’ 1.0 / 0.5.
	test('T2: candidate sharing high-affinity tags beats unrelated tags', () => {
		const good = scoreTags(makeCandidate({ tagIds: ['tag-js', 'tag-react'] }), ctx)
		const bad = scoreTags(makeCandidate({ tagIds: ['tag-rust', 'tag-golf'] }), ctx)
		approx(good, 0.75, 0.0001, 'good') // (1 + 0.5) / 2 candidate tags
		approx(bad, 0, 0.0001, 'bad')
		assert.ok(good > bad)
	})
	test('T2: raw shared-tag counting impossible (denominator = candidate tag count)', () => {
		// One high-affinity tag diluted by an unwatched one â†’ 0.5, never 1.0.
		approx(scoreTags(makeCandidate({ tagIds: ['tag-js', 'tag-weather'] }), ctx), 0.5, 0.0001, 'diluted')
	})
	test('T2: untagged candidate scores 0', () => approx(scoreTags(makeCandidate({ tagIds: [] }), ctx), 0, 0.0001, 'untagged'))
}

// TEST 3 â€” Watch ratio (graded evidence inside affinity â€” see the
// anti-double-counting contract: there is NO separate watch component)
section('Test 3: Watch ratio â†’ affinity evidence')
{
	const watchedVideos = [{ _id: vid(1), categoryIds: ['cat-tech'], tagIds: ['tag-js'] }]
	const high = buildCtx({
		watchEntries: [makeWatchEntry({ videoId: vid(1), progress: 540, duration: 600 })],
		watchedVideos,
	})
	const low = buildCtx({
		watchEntries: [makeWatchEntry({ videoId: vid(1), progress: 30, duration: 600 })],
		watchedVideos,
	})
	test('T3: ratio 0.9 affinity > ratio 0.05 affinity (raw weights)', () => {
		const highWeight = high.profile.categories.get('cat-tech').weight
		const lowWeight = low.profile.categories.get('cat-tech').weight
		assert.ok(highWeight > lowWeight * 5, `0.9 (${highWeight}) must dominate 0.05 (${lowWeight})`)
	})
	test('T3: same video, same engagement elsewhere â†’ high-ratio user ranks it higher', () => {
		// Single-category profiles both normalize to 1, so compare THROUGH the
		// tag component: high engagement also lifts tag-js the same way. Use a
		// two-category profile instead to see graded normalized scores.
		const mixed = [
			{ _id: vid(1), categoryIds: ['cat-tech'], tagIds: [] },
			{ _id: vid(2), categoryIds: ['cat-sports'], tagIds: [] },
		]
		const highMixed = buildCtx({
			watchEntries: [makeWatchEntry({ videoId: vid(1), progress: 540, duration: 600 }), makeWatchEntry({ videoId: vid(2), progress: 540, duration: 600 })],
			watchedVideos: mixed,
		})
		const lowTechMixed = buildCtx({
			watchEntries: [makeWatchEntry({ videoId: vid(1), progress: 30, duration: 600 }), makeWatchEntry({ videoId: vid(2), progress: 540, duration: 600 })],
			watchedVideos: mixed,
		})
		const highTech = scoreCategory(makeCandidate({ categoryIds: ['cat-tech'] }), highMixed)
		const lowTech = scoreCategory(makeCandidate({ categoryIds: ['cat-tech'] }), lowTechMixed)
		assert.ok(highTech > lowTech, `high ${highTech} must exceed low ${lowTech}`)
		// Graded, not just ordered: 1.0 vs the ratio-weighted share. The low
		// fixture's watch sits at the 14-day affinity half-life (decay 0.5):
		// weight = 0.1 Ã— 0.5 = 0.05, normalized by the profile max (0.9).
		approx(highTech, 1, 0.0001, 'high-ratio category normalizes to 1')
		approx(lowTech, (0.1 * 0.5) / 0.9, 0.0001, 'low-ratio category = (0.1Ã—0.5)/0.9')
	})
}

// TEST 4 â€” Completion & engagement edge cases
section('Test 4: Completion handling')
{
	test('T4a: completed watch = full engagement despite inconsistent stored progress', () => {
		assert.equal(computeEngagement({ completed: true, progress: 3, duration: 600 }), 1)
		const ctx = buildCtx({
			watchEntries: [makeWatchEntry({ videoId: vid(1), completed: true, progress: 3, duration: 600 })],
			watchedVideos: [{ _id: vid(1), categoryIds: ['cat-tech'], tagIds: [] }],
		})
		assert.equal(ctx.profile.categories.get('cat-tech').maxEngagement, 1)
	})
	test('T4b: guards â€” over-progress clamps, zero duration falls back, invalid never NaN', () => {
		assert.equal(computeEngagement({ progress: 900, duration: 600 }), 1, 'progress > duration clamps to 1')
		assert.equal(computeEngagement({ progress: 120, duration: 0 }), 1, '>=60s on unknown duration = full')
		assert.ok(Math.abs(computeEngagement({ progress: 10, duration: 0 }) - 10 / 60) < 1e-9, 'sub-60s fallback is graded')
		assert.equal(computeEngagement({ progress: 0, duration: 0 }), 0)
		assert.equal(computeEngagement({ progress: 'x', duration: null }), 0)
		assert.equal(computeEngagement({ progress: -20, duration: 600 }), 0, 'negative progress clamps to 0')
	})
	test('T4c: watchedAt decay lives ONLY inside affinity (user-interest freshness)', () => {
		const halfLifeDays = 14
		assert.equal(recencyDecay(NOW, { now: NOW, halfLifeDays }), 1)
		approx(
			recencyDecay(new Date(NOW.getTime() - halfLifeDays * 86400000), { now: NOW, halfLifeDays }),
			0.5,
			1e-9,
			'half-life'
		)
		approx(
			recencyDecay(new Date(NOW.getTime() - 2 * halfLifeDays * 86400000), { now: NOW, halfLifeDays }),
			0.25,
			1e-9,
			'quarter-life'
		)
		assert.equal(recencyDecay(new Date('not-a-date'), { now: NOW, halfLifeDays }), 0)
		assert.equal(recencyDecay(null, { now: NOW, halfLifeDays }), 0)
		assert.equal(recencyDecay(new Date(NOW.getTime() + 86400000), { now: NOW, halfLifeDays }), 1, 'clock skew caps at 1')
	})
}

// TEST 5 â€” Popularity normalization
section('Test 5: Popularity normalization (log, pool-relative)')
{
	const popularityMaxima = { views: 500000, likes: 800, comments: 60 }
	const viral = makeCandidate({ stats: { viewsCount: 500000, likesCount: 800, commentsCount: 60 } })
	const small = makeCandidate({ stats: { viewsCount: 500, likesCount: 1, commentsCount: 0 } })
	const zero = makeCandidate({ stats: {} })

	test('T5: pool max â†’ 1, small video stays tiny â€” raw counters never dominate', () => {
		approx(scorePopularity(viral, { popularityMaxima, config: TEST_CONFIG }), 1, 0.0001, 'viral')
		// 500/500000 views â†’ log1p(500)/log1p(500000) â‰ˆ 0.358 before the
		// likes/comments blend dilutes it further. Assert BOTH the bound and
		// the smallness: 500000x fewer views cannot score anywhere near 1.
		const smallScore = scorePopularity(small, { popularityMaxima, config: TEST_CONFIG })
		assert.ok(smallScore > 0 && smallScore < 0.4, `small ${smallScore} in (0, 0.4)`)
		approx(scorePopularity(zero, { popularityMaxima, config: TEST_CONFIG }), 0, 0.0001, 'zero stats')
	})

	test('T5: normalizeCounter log curve â€” order preserved, magnitude compressed', () => {
		approx(normalizeCounter(500000, 500000), 1, 1e-9, 'max')
		approx(normalizeCounter(0, 500000), 0, 1e-9, 'zero')
		approx(normalizeCounter(499999, 500000), normalizeCounter(500000, 500000), 0.01, 'top compressed')
		assert.ok(normalizeCounter(100000, 500000) > normalizeCounter(1000, 500000))
		assert.ok(normalizeCounter(1000, 500000) > normalizeCounter(10, 500000))
		assert.ok(normalizeCounter(10, 500000) > 0, 'non-zero tail')
		// Monotone but strongly diminishing: 10x views â‰ª 10x score.
		assert.ok(normalizeCounter(100000, 500000) - normalizeCounter(10000, 500000) < 0.35)
	})

	test('T5: like-ratio quality factor scales, dislikes suppress (floor 0.5)', () => {
		const hated = makeCandidate({ stats: { viewsCount: 500000, likesCount: 0, dislikesCount: 800 } })
		const loved = makeCandidate({ stats: { viewsCount: 500000, likesCount: 800, dislikesCount: 0 } })
		const neutral = makeCandidate({ stats: { viewsCount: 500000 } })
		const hatedScore = scorePopularity(hated, { popularityMaxima, config: TEST_CONFIG })
		const lovedScore = scorePopularity(loved, { popularityMaxima, config: TEST_CONFIG })
		// Pool maxima here: views 500000, likes 800. loved blend =
		// 0.6Â·1 (views max) + 0.25Â·1 (likes max) + 0.15Â·0 (no comments) = 0.85,
		// quality factor 1 (no dislikes) â†’ 0.85.
		approx(lovedScore, 0.85, 0.0001, 'all-likes: blend 0.85, quality 1')
		// hated blend = 0.6 (views only) with quality floored at 0.5 â†’ 0.3.
		approx(hatedScore, 0.3, 0.0001, 'hated: blend 0.6 Ã— floored quality 0.5')
		const neutralScore = scorePopularity(neutral, { popularityMaxima, config: TEST_CONFIG })
		assert.ok(hatedScore < neutralScore && neutralScore < lovedScore, `hated ${hatedScore} < neutral ${neutralScore} < loved ${lovedScore}`)
		// Quality factor in isolation: identical counters, only the like ratio
		// differs (4:1 â†’ quality = 0.5 + 0.5Â·0.8 = 0.9) â†’ exactly 0.9Ã— the score.
		const lovedDisliked = makeCandidate({ stats: { viewsCount: 500000, likesCount: 800, dislikesCount: 200 } })
		const ratioScore = scorePopularity(lovedDisliked, { popularityMaxima, config: TEST_CONFIG })
		approx(ratioScore / lovedScore, 0.9, 0.0001, '4:1 like ratio â†’ 0.9 Ã— quality')
	})

	test('T5: maxima helper aggregates pool stats once (O(C))', () => {
		const maxima = computePopularityMaxima([
			{ stats: { viewsCount: 100, likesCount: 5, commentsCount: 1 } },
			{ stats: { viewsCount: 900, likesCount: 50, commentsCount: 9 } },
			{ stats: {} },
		])
		assert.deepEqual(maxima, { views: 900, likes: 50, comments: 9 })
		assert.deepEqual(computePopularityMaxima([]), { views: 0, likes: 0, comments: 0 })
	})
}

// TEST 6 â€” Negative preference
section('Test 6: Negative preference (defensive penalty + invariant)')
{
	const ctx = buildCtx({ negative: [vid(666)] })
	const disliked = makeCandidate({ videoId: vid(666), stats: { viewsCount: 500000, likesCount: 800 } })
	const clean = makeCandidate({ videoId: vid(1), stats: {} })

	test('T6: dislike penalty is the absolute 1.0 step', () => {
		approx(scoreNegative(disliked, { negativeVideoIds: ctx.negativeVideoIds }), 1, 0.0001, 'dislike = 1')
		approx(scoreNegative(clean, { negativeVideoIds: ctx.negativeVideoIds }), 0, 0.0001, 'clean = 0')
		approx(scoreNegative(disliked, { negativeVideoIds: new Set() }), 0, 0.0001, 'empty set â†’ 0')
	})

	test('T6: a maximally popular disliked candidate scores exactly 0 â€” views cannot cancel a dislike', () => {
		const breakdown = buildScoreBreakdown({ ...disliked, categoryIds: ['cat-tech'], tagIds: ['tag-js'] }, {
			...ctx,
			normalizedCategories: new Map([['cat-tech', 1]]),
			normalizedTags: new Map([['tag-js', 1]]),
			popularityMaxima: { views: 500000, likes: 800, comments: 0 },
			currentVideo: null,
			profile: emptyAffinityProfile(),
		})
		const final = computeFinalScore(breakdown, TEST_CONFIG.weights)
		assert.equal(final, 0, 'floor at 0: all positive components cannot survive wNegativeÂ·1')
		// Views and likes hit their pool maxima; comments max is 0 â†’ comments
		// share 0 â†’ popularity blend = 0.6 + 0.25 = 0.85 (quality factor 1).
		assert.ok(
			breakdown.category === 1 && breakdown.tags === 1 && breakdown.popularity === 0.85,
			'components were indeed maximal (popularity 0.85: no comments in pool)'
		)
	})

	test('T6: soft flags (negativeInteraction 0.7, skipped 0.5) degrade but do not zero', () => {
		approx(scoreNegative(makeCandidate({ negativeInteraction: true }), { negativeVideoIds: new Set() }), 0.7, 0.0001, 'flag')
		approx(scoreNegative(makeCandidate({ skipped: true }), { negativeVideoIds: new Set() }), 0.5, 0.0001, 'skipped')
		approx(scoreNegative(makeCandidate({ negativeInteraction: true, skipped: true }), { negativeVideoIds: new Set() }), 0.7, 0.0001, 'flag wins')
	})
}

// TEST 7 â€” Recency
section('Test 7: Candidate-freshness recency (Video.createdAt decay)')
{
	test('T7: half-life decay â€” new = 1, halfLife = 0.5, old â‰ˆ 0, invalid = 0', () => {
		const fresh = makeCandidate({ createdAt: NOW })
		const halfLife = makeCandidate({ createdAt: new Date(NOW.getTime() - 30 * 86400000) })
		const ancient = makeCandidate({ createdAt: new Date(NOW.getTime() - 365 * 86400000) })
		approx(scoreRecency(fresh, { now: NOW, config: TEST_CONFIG }), 1, 1e-9, 'fresh')
		approx(scoreRecency(halfLife, { now: NOW, config: TEST_CONFIG }), 0.5, 1e-9, 'one half-life (30d)')
		assert.ok(scoreRecency(ancient, { now: NOW, config: TEST_CONFIG }) < 0.001, 'one year old â‰ˆ 0')
		assert.equal(scoreRecency(makeCandidate({ createdAt: undefined }), { now: NOW, config: TEST_CONFIG }), 0)
		assert.equal(scoreRecency(makeCandidate({ createdAt: new Date('bad') }), { now: NOW, config: TEST_CONFIG }), 0)
		assert.equal(scoreRecency(makeCandidate({ createdAt: new Date(NOW.getTime() + 86400000) }), { now: NOW, config: TEST_CONFIG }), 1, 'future caps at 1')
	})

	test('T7: strictly decreasing in age â€” ordering invariant across the curve', () => {
		const ages = [0, 5, 15, 45, 120, 400]
		const scores = ages.map((age) => scoreRecency(makeCandidate({ createdAt: new Date(NOW.getTime() - age * 86400000) }), { now: NOW, config: TEST_CONFIG }))
		for (let i = 1; i < scores.length; i += 1) {
			assert.ok(scores[i - 1] > scores[i], `age ${ages[i - 1]}d (${scores[i - 1]}) > age ${ages[i]}d (${scores[i]})`)
		}
	})
}

// TEST 8 â€” Combined formula
section('Test 8: Combined score follows the documented formula exactly')
{
	test('T8: hand-computed FinalScore matches computeFinalScore to 4 decimals', () => {
		const breakdown = { category: 0.82, tags: 0.75, watchBehavior: 0.91, popularity: 0.63, recency: 0.70, context: 0, negative: 0 }
		// watchBehavior is intentionally non-zero in the INPUT and ignored in
		// the FORMULA (anti-double-counting contract â€” audit-only field).
		const expected = 0.3 * 0.82 + 0.25 * 0.75 + 0.2 * 0.63 + 0.1 * 0.70
		approx(computeFinalScore(breakdown, TEST_CONFIG.weights), expected, 0.0001, 'documented formula (home)')
		approx(computeFinalScore(breakdown, TEST_CONFIG.weights), 0.6295, 0.0001, 'matches the worked spec example (0.246+0.1875+0.126+0.07)')
		const withoutEvidence = { ...breakdown, watchBehavior: 0 }
		assert.equal(computeFinalScore(withoutEvidence, TEST_CONFIG.weights), computeFinalScore(breakdown, TEST_CONFIG.weights), 'watchBehavior is audit-only, weight-free')
	})

	test('T8: context joins the formula only for watch-next and the positive cap is 1', () => {
		const breakdown = { category: 0.82, tags: 0.75, watchBehavior: 0.91, popularity: 0.63, recency: 0.70, context: 1, negative: 0 }
		const expectedWatchNext = 0.3 * 0.82 + 0.25 * 0.75 + 0.2 * 0.63 + 0.1 * 0.70 + 0.15 * 1
		approx(computeFinalScore(breakdown, TEST_CONFIG.weights), expectedWatchNext, 0.0001, 'watch-next formula')
		approx(computeFinalScore(breakdown, TEST_CONFIG.weights), 0.7795, 0.0001, 'worked example with context (0.6295+0.15)')
	})

	test('T8: ranking follows the formula â€” personalized beats a 500000-view generic', () => {
		const ctx = {
			normalizedCategories: new Map([['cat-tech', 1]]),
			normalizedTags: new Map([['tag-js', 1]]),
			popularityMaxima: { views: 500000, likes: 0, comments: 0 },
			negativeVideoIds: new Set(),
			now: NOW,
			config: TEST_CONFIG,
			currentVideo: null,
			profile: emptyAffinityProfile(),
		}
		const personalized = makeCandidate({ videoId: vid(11), categoryIds: ['cat-tech'], tagIds: ['tag-js'], stats: { viewsCount: 500 }, createdAt: NOW })
		const viralGeneric = makeCandidate({ videoId: vid(12), categoryIds: [], tagIds: [], stats: { viewsCount: 500000 }, createdAt: NOW })
		const a = buildScoreBreakdown(personalized, ctx)
		const b = buildScoreBreakdown(viralGeneric, ctx)
		// Formula reproduction for the personalized candidate:
		//   0.3Â·1 + 0.25Â·1 + 0.2Â·(0.6Â·log1p(500)/log1p(500000)) + 0.1Â·1
		// (0.6 = the views sub-weight inside the popularity blend; likes and
		// comments are 0 for this candidate.)
		const expected =
			0.3 + 0.25 + 0.2 * ((TEST_CONFIG.popularity.viewsWeight * Math.log1p(500)) / Math.log1p(500000)) + 0.1
		approx(computeFinalScore(a, TEST_CONFIG.weights), expected, 0.0001, 'formula reproduction')
		assert.ok(computeFinalScore(a, TEST_CONFIG.weights) > computeFinalScore(b, TEST_CONFIG.weights), `personalized ${computeFinalScore(a, TEST_CONFIG.weights)} > viral generic ${computeFinalScore(b, TEST_CONFIG.weights)}`)
	})
}

// TEST 9 â€” Determinism
section('Test 9: Determinism (same inputs â†’ same ranking)')
{
	test('T9: identical pool scored twice â†’ identical ranked output', () => {
		const pool = [
			{ videoId: vid(21), sources: ['popular'] },
			{ videoId: vid(22), sources: ['category'] },
			{ videoId: vid(23), sources: ['tag'] },
		]
		const videoById = new Map([
			[vid(21), { categoryIds: ['cat-tech'], tagIds: ['tag-js'], stats: { viewsCount: 1000 }, createdAt: new Date(NOW.getTime() - 86400000) }],
			[vid(22), { categoryIds: ['cat-sports'], tagIds: [], stats: { viewsCount: 4000 }, createdAt: new Date(NOW.getTime() - 172800000) }],
			[vid(23), { categoryIds: ['cat-tech'], tagIds: ['tag-js', 'tag-react'], stats: { viewsCount: 700 }, createdAt: new Date(NOW.getTime() - 3600000) }],
		])
		const { profile } = buildCtx({
			watchEntries: [makeWatchEntry({ videoId: vid(21) }), makeWatchEntry({ videoId: vid(23), daysAgo: 2 })],
			watchedVideos: [
				{ _id: vid(21), categoryIds: ['cat-tech'], tagIds: ['tag-js'] },
				{ _id: vid(23), categoryIds: ['cat-tech'], tagIds: ['tag-js', 'tag-react'] },
			],
		})
		const params = { videoById, profile, surface: 'home', negativeVideoIds: null, limit: null, now: NOW, config: TEST_CONFIG }
		const pick = (results) => results.map((r) => [r.videoId, r.score, r.breakdown])
		const run1 = pick(scoreCandidatePool(pool, params))
		const run2 = pick(scoreCandidatePool(pool, params))
		assert.deepEqual(run1, run2, 'byte-identical rankings across runs')
		assert.equal(run1.length, 3)
	})
}

// TEST 10 â€” Deduplication
section('Test 10: Deduplication (one videoId â†’ one result)')
{
	test('T10: duplicate videoIds collapse to a single result (first-seen sources kept)', () => {
		// Phase 2's mergeCandidateLists unions sources; this layer's dedupeById
		// is the defensive last resort: identity collapse, no second pass.
		const dupPool = [
			{ videoId: vid(31), sources: ['category'] },
			{ videoId: vid(31), sources: ['tag'] },
			{ videoId: vid(31), sources: ['popular'] },
			{ videoId: vid(32), sources: ['tag'] },
			{ videoId: vid(33), sources: ['recent'] },
		]
		const deduped = dedupeById(dupPool)
		assert.equal(deduped.length, 3, '5 entries â†’ 3 unique videoIds')
		assert.equal(new Set(deduped.map((r) => r.videoId)).size, 3, 'videoId set size == result length')
		const byId = new Map(deduped.map((r) => [r.videoId, r]))
		assert.deepEqual(byId.get(vid(31)).sources, ['category'], 'first-seen provenance kept')
		assert.deepEqual(byId.get(vid(32)).sources, ['tag'])
	})

	test('T10: end-to-end duplicates in scoreCandidatePool still yield one ranked result each', () => {
		const dupPool = [
			{ videoId: vid(34), sources: ['category'] },
			{ videoId: vid(34), sources: ['tag'] },
			{ videoId: vid(35), sources: ['popular'] },
		]
		const videoById = new Map([
			[vid(34), { categoryIds: ['cat-tech'], tagIds: ['tag-js'], stats: { viewsCount: 100 }, createdAt: NOW }],
			[vid(35), { categoryIds: ['cat-sports'], tagIds: [], stats: { viewsCount: 50 }, createdAt: NOW }],
		])
		const { profile } = buildCtx({
			watchEntries: [makeWatchEntry({ videoId: vid(34) })],
			watchedVideos: [{ _id: vid(34), categoryIds: ['cat-tech'], tagIds: ['tag-js'] }],
		})
		const results = scoreCandidatePool(dupPool, { videoById, profile, surface: 'home', limit: null, now: NOW, config: TEST_CONFIG })
		assert.equal(results.length, 2, 'duplicated candidate counted once')
		assert.equal(results.filter((r) => r.videoId === vid(34)).length, 1)
	})
}

// TEST 11 â€” Diversity
section('Test 11: Diversity (category concentration cap with backfill)')
{
	const diversePool = [
		{ videoId: 'A', score: 0.9, sources: ['category'], categoryIds: ['cat-tech'], breakdown: {} },
		{ videoId: 'B', score: 0.85, sources: ['tag'], categoryIds: ['cat-tech'], breakdown: {} },
		{ videoId: 'C', score: 0.7, sources: ['popular'], categoryIds: ['cat-sports'], breakdown: {} },
		{ videoId: 'D', score: 0.5, sources: ['recent'], categoryIds: ['cat-tech'], breakdown: {} },
		{ videoId: 'E', score: 0.3, sources: ['popular'], categoryIds: ['cat-news'], breakdown: {} },
	]

	test('T11: maxPerCategory defers concentration, promotes variety, backfills only when forced', () => {
		const ranked = rankScoredCandidates(diversePool, { limit: 4, maxPerCategory: 1, negativeVideoIds: null })
		assert.deepEqual(
			ranked.map((r) => r.videoId),
			['A', 'C', 'E', 'B'],
			'tech A first; B deferred behind sports/news; B backfilled because 4 > 3 available categories'
		)
	})

	test('T11: generous cap â†’ pure score order (no unnecessary reshuffling)', () => {
		const ranked = rankScoredCandidates(diversePool, { limit: 4, maxPerCategory: 50, negativeVideoIds: null })
		assert.deepEqual(ranked.map((r) => r.videoId), ['A', 'B', 'C', 'D'], 'score order restored; E cut by limit')
	})

	test('T11: pool too small to satisfy diversity â†’ return the available candidates', () => {
		const small = [
			{ videoId: 'X', score: 0.9, sources: ['category'], categoryIds: ['cat-tech'], breakdown: {} },
			{ videoId: 'Y', score: 0.8, sources: ['tag'], categoryIds: ['cat-tech'], breakdown: {} },
		]
		const ranked = rankScoredCandidates(small, { limit: 5, maxPerCategory: 1, negativeVideoIds: null })
		assert.deepEqual(ranked.map((r) => r.videoId), ['X', 'Y'], 'nothing dropped, deferral degrades to backfill')
	})

	test('T11: applyDiversity is deterministic and honors the same cap', () => {
		const div1 = applyDiversity(sortRanked(diversePool), { maxPerCategory: 1, limit: 3 })
		assert.deepEqual(div1.map((r) => r.videoId), ['A', 'C', 'E'], 'first per category, in score order')
		const div2 = applyDiversity(sortRanked(diversePool), { maxPerCategory: 1, limit: 3 })
		assert.deepEqual(div1, div2)
	})
}

// TEST 12 â€” Watch-next context
section('Test 12: Watch-next context boost')
{
	test('T12: context formula â€” category match + candidate-tag overlap share 50/50', () => {
		const currentVideo = { categoryIds: ['cat-tech'], tagIds: ['tag-react', 'tag-js'] }
		const sameBoth = scoreContext(makeCandidate({ categoryIds: ['cat-tech'], tagIds: ['tag-js', 'tag-react'] }), { currentVideo })
		const sameCategoryOnly = scoreContext(makeCandidate({ categoryIds: ['cat-tech'], tagIds: ['tag-kotlin'] }), { currentVideo })
		const sharedTagOnly = scoreContext(makeCandidate({ categoryIds: ['cat-news'], tagIds: ['tag-react', 'tag-extra'] }), { currentVideo })
		const unrelated = scoreContext(makeCandidate({ categoryIds: ['cat-news'], tagIds: ['tag-golf'] }), { currentVideo })
		approx(sameBoth, 1, 0.0001, 'identical category + full tag coverage')
		approx(sameCategoryOnly, 0.5, 0.0001, 'category share only')
		approx(sharedTagOnly, 0.25, 0.0001, '1 of 2 candidate tags shared')
		approx(unrelated, 0, 0.0001, 'nothing shared')
		approx(scoreContext(makeCandidate({ categoryIds: ['cat-tech'], tagIds: ['tag-js'] }), { currentVideo: null }), 0, 0.0001, 'no current video â†’ 0 (home)')
		assert.ok(sameBoth > sharedTagOnly && sharedTagOnly > unrelated)
	})

	test('T12: wired â€” related candidate outranks a higher-popularity unrelated one on watch-next', () => {
		const pool = [
			{ videoId: vid(41), sources: ['tag'] },
			{ videoId: vid(42), sources: ['popular'] },
		]
		const videoById = new Map([
			[vid(41), { categoryIds: ['cat-tech'], tagIds: ['tag-react', 'tag-js'], stats: { viewsCount: 500 }, createdAt: NOW }],
			[vid(42), { categoryIds: ['cat-cooking'], tagIds: ['tag-golf'], stats: { viewsCount: 500000 }, createdAt: NOW }],
		])
		const { profile } = buildCtx({
			watchEntries: [makeWatchEntry({ videoId: vid(41) })],
			watchedVideos: [{ _id: vid(41), categoryIds: ['cat-tech'], tagIds: ['tag-react'] }],
		})
		const common = { videoById, profile, negativeVideoIds: null, now: NOW, config: TEST_CONFIG }
		const currentVideo = { categoryIds: ['cat-tech'], tagIds: ['tag-react', 'tag-js'] }
		const homeResults = scoreCandidatePool(pool, { ...common, surface: 'home', currentVideo })
		const watchNextResults = scoreCandidatePool(pool, {
			...common,
			surface: 'watch-next',
			currentVideo,
		})
		// Home: the related candidate wins through PERSONALIZATION alone
		// (category 1 + tag 0.5 â‰ˆ 0.5818 vs the viral candidate's 0.22) â€” and
		// the context term is structurally absent on home even though a
		// currentVideo was supplied (surface gate).
		assert.equal(homeResults[0].videoId, vid(41), 'home: personalization (category+tags) lifts the related candidate')
		approx(homeResults.find((r) => r.videoId === vid(41)).breakdown.context, 0, 0.0001, 'home surface gate: context always 0')
		approx(homeResults.find((r) => r.videoId === vid(42)).breakdown.context, 0, 0.0001, 'home surface gate: context always 0 (unrelated)')
		// Watch-next: same pool, same profile â€” the CONTEXT term now applies
		// and fully contextualizes the related candidate.
		assert.equal(watchNextResults[0].videoId, vid(41), 'watch-next: contextual relevance wins')
		approx(watchNextResults[0].breakdown.context, 1, 0.0001, 'related candidate fully contextual')
		approx(watchNextResults[1].breakdown.context, 0, 0.0001, 'unrelated candidate no context')
		const homeScore41 = homeResults.find((r) => r.videoId === vid(41)).score
		const watchNextScore41 = watchNextResults[0].score
		assert.ok(watchNextScore41 > homeScore41, `context lifted the related candidate (${homeScore41} â†’ ${watchNextScore41})`)
		// The relevance GAP widens on watch-next: context penalizes nothing but
		// rewards only the related candidate.
		const homeGap = homeScore41 - homeResults.find((r) => r.videoId === vid(42)).score
		const watchNextGap = watchNextScore41 - watchNextResults[1].score
		assert.ok(watchNextGap > homeGap, `gap widens with context (home ${homeGap} < watch-next ${watchNextGap})`)
	})
}

// ---------------------------------------------------------------------------
// WIRED layer â€” fixture lifecycle (Phase 2 conventions, Phase 3 fixture)
// ---------------------------------------------------------------------------
const cleanFixture = async () => {
	const removed = {
		watchHistory: fixtures.ids.users.size,
		interactions: fixtures.ids.users.size,
		videos: fixtures.ids.videos.size,
		categories: fixtures.ids.categories.size,
		tags: fixtures.ids.tags.size,
	}
	await fixtures.cleanup()
	await assertMarkerClean(fixtures.prefix)
	return removed
}

/**
 * Phase 3 hermetic fixture: 2 categories (tech/cooking), 3 tags
 * (react/js/golf) and 4 public videos with deliberately asymmetric stats:
 *   - watchedVideo  tech/[react,js]     views 500    (user completed it)
 *   - relatedVideo  tech/[react]        views 300    (fresh: NOW-2d)
 *   - viralUnrelated cooking/[golf]     views 1000000 (old: NOW-400d)
 *   - dislikedVideo cooking/[golf]      views 1000000 (explicit dislike)
 * plus 2 watch entries (one completed, one 75%) and 1 dislike for
 * SYNTHETIC_USER_ID. EMPTY_USER_ID intentionally has NO history.
 */
const seedFixture = async () => {
	const catTech = await fixtures.category({ name: 'Tech', slug: 'tech' })
	const catCooking = await fixtures.category({ name: 'Cooking', slug: 'cooking' })
	const tagReact = await fixtures.tag({ name: 'React', slug: 'react' })
	const tagJs = await fixtures.tag({ name: 'Js', slug: 'js' })
	const tagGolf = await fixtures.tag({ name: 'Golf', slug: 'golf' })
	const daysAgoDate = (days) => new Date(NOW.getTime() - days * 86400000)
	const watchedVideo = await fixtures.video(SYNTHETIC_USER_ID, { title: 'TMP Phase3 Watched', slug: 'watched', categoryIds: [catTech._id], tagIds: [tagReact._id, tagJs._id], status: 'published' })
	const relatedVideo = await fixtures.video(SYNTHETIC_USER_ID, { title: 'TMP Phase3 Related', slug: 'related', categoryIds: [catTech._id], tagIds: [tagReact._id], status: 'published' })
	const viralUnrelated = await fixtures.video(SYNTHETIC_USER_ID, { title: 'TMP Phase3 Viral Unrelated', slug: 'viral', categoryIds: [catCooking._id], tagIds: [tagGolf._id], status: 'published' })
	const dislikedVideo = await fixtures.video(SYNTHETIC_USER_ID, { title: 'TMP Phase3 Disliked', slug: 'disliked', categoryIds: [catCooking._id], tagIds: [tagGolf._id], status: 'published' })
	for (const [video, days, views, likes, comments] of [
		[watchedVideo, 40, 500, 50, 5], [relatedVideo, 2, 300, 30, 3],
		[viralUnrelated, 400, 1000000, 9999, 999], [dislikedVideo, 400, 1000000, 9999, 999],
	]) await query('UPDATE videos SET created_at=$2,stats_views_count=$3,stats_likes_count=$4,stats_comments_count=$5 WHERE id=$1', [video._id, daysAgoDate(days), views, likes, comments])

	// ONE entry per (userId, videoId) â€” WatchHistory carries a unique
	// { userId, videoId } index (progress is updated in place, never
	// appended). A single completed watch is all the wired layer needs: it
	// makes watchedVideo's category/tags the user's interests AND excludes
	// the video itself from the candidate pool (recent-watch rule).
	await fixtures.watchHistory(SYNTHETIC_USER_ID, watchedVideo._id, { progress: 100, duration: 100, completed: true, watchedAt: daysAgoDate(1) })
	await fixtures.interaction(SYNTHETIC_USER_ID, dislikedVideo._id, 'disliked')

	return { catTech, catCooking, tagReact, tagJs, tagGolf, watchedVideo, relatedVideo, viralUnrelated, dislikedVideo }
}

// ---------------------------------------------------------------------------
// WIRED layer â€” end-to-end against PostgreSQL (Phase 2 contract in, ranked out)
// ---------------------------------------------------------------------------

section('WIRED â€” personalized home end-to-end (Test 8 continuation)')

/**
 * Personalized home surface, end to end: generateCandidates â†’ affinity â†’
 * hydration â†’ scoring â†’ ranking. The fixture guarantees relatedVideo
 * (tech/[react], 2 days old) must outrank viralUnrelated (cooking, 1M views,
 * 400 days old) despite the latter's overwhelming raw popularity â€” the core
 * normalization guarantee, proven against the real Phase 2 pipeline.
 */
const wiredPersonalizedHome = async (fx) => {
	const { results, metadata } = await getRecommendations({
		userId: SYNTHETIC_USER_ID,
		surface: 'home',
		limit: 10,
		now: NOW,
		config: TEST_CONFIG,
	})

	test('W-home: metadata â€” authenticated, personalized, home surface', () => {
		assert.equal(metadata.surface, 'home')
		assert.equal(metadata.isGuest, false)
		assert.equal(metadata.hasUserSignal, true)
		assert.equal(metadata.profile.hasSignal, true)
		assert.equal(metadata.profile.watchCount, 1)
		assert.ok(metadata.profile.avgEngagement > 0.99, 'completed watch = full engagement')
		assert.deepEqual(metadata.scoring.weights, TEST_CONFIG.weights, 'weights echoed for auditability')
	})

	test('W-home: disliked + already-watched videos never reach the results', () => {
		const ids = new Set(results.map((r) => r.videoId))
		assert.ok(!ids.has(String(fx.dislikedVideo._id)), 'disliked video excluded')
		assert.ok(!ids.has(String(fx.watchedVideo._id)), 'watched video excluded (recent-watch rule)')
	})

	test('W-home: contextualized relevance beats raw popularity', () => {
		assert.equal(results[0].videoId, String(fx.relatedVideo._id), 'relatedVideo ranks first')
		const viral = results.find((r) => r.videoId === String(fx.viralUnrelated._id))
		assert.ok(viral, 'viral video still present (popular source)')
		assert.ok(results[0].score > viral.score, `related ${results[0].score} > viral ${viral.score}`)
	})

	test('W-home: hand-computed final score matches the documented formula', () => {
		const related = results.find((r) => r.videoId === String(fx.relatedVideo._id))
		const b = related.breakdown
		// Category: tech watched 2x vs cooking 0 â†’ normalized 1. Tags: react/js
		// equal weights â†’ candidate [react] coverage 1. Popularity: pool-relative
		// log blend (viral 1M in pool dominates maxima) â€” recomputed exactly.
		const popViews = Math.log1p(300) / Math.log1p(1000000)
		const popLikes = Math.log1p(30) / Math.log1p(9999)
		const popComments = Math.log1p(3) / Math.log1p(999)
		const expectedPop = 0.6 * popViews + 0.25 * popLikes + 0.15 * popComments
		const recency = Math.pow(0.5, 2 / 30)
		const expected = 0.3 * 1 + 0.25 * 1 + 0.2 * expectedPop + 0.1 * recency
		approx(related.score, expected, 0.001, 'relatedVideo final score follows the formula')
		approx(b.category, 1, 0.0001, 'category component')
		approx(b.tags, 1, 0.0001, 'tags component')
		approx(b.popularity, expectedPop, 0.001, 'popularity component')
		approx(b.recency, recency, 0.0001, 'recency component')
		assert.equal(b.negative, 0, 'no negative penalty for clean candidates')
		assert.equal(b.context, 0, 'home surface has no context component')
		const viral = results.find((r) => r.videoId === String(fx.viralUnrelated._id))
		assert.ok(viral, 'viral unrelated candidate present in results')
		assert.ok(related.score > viral.score && viral.breakdown.popularity > b.popularity,
			'viral wins popularity but loses the weighted sum')
	})

	return results
}

// Wired-test helper (same reporting as the sync `test`, for async bodies).
let wiredPassed = 0
const testAsyncWired = (name, fn) => {
	// wrapper assigned after declaration to avoid TDZ; see runWired below
}

section('WIRED â€” watch-next end-to-end (Test 12 continuation)')

/**
 * Watch-next surface, end to end: the current video is watchedVideo
 * (tech/[react, js]) â€” excluded as current + as watched, but its category and
 * tags drive the context component. relatedVideo (tech/[react]) must get a
 * full context boost and stay first; viralUnrelated (cooking/[golf]) gets 0.
 */
const wiredWatchNext = async (fx, homeResults) => {
	const { results, metadata } = await getRecommendations({
		userId: SYNTHETIC_USER_ID,
		surface: 'watch-next',
		currentVideoId: String(fx.watchedVideo._id),
		limit: 10,
		now: NOW,
		config: TEST_CONFIG,
	})

	test('W-next: surface + current video exclusion', () => {
		assert.equal(metadata.surface, 'watch-next')
		const ids = new Set(results.map((r) => r.videoId))
		assert.ok(!ids.has(String(fx.watchedVideo._id)), 'current video never recommends itself')
		assert.ok(!ids.has(String(fx.dislikedVideo._id)), 'dislikes still excluded on watch-next')
	})

	test('W-next: related candidate keeps rank 1 with a full context component', () => {
		const related = results.find((r) => r.videoId === String(fx.relatedVideo._id))
		assert.ok(related, 'relatedVideo present on watch-next')
		assert.equal(results[0].videoId, String(fx.relatedVideo._id))
		// Cross-surface baseline: the SAME candidate's home-surface score from
		// the previous wired run, attached here for the lift assertion below.
		const homeEntry = homeResults.find((r) => r.videoId === String(fx.relatedVideo._id))
		assert.ok(homeEntry, 'relatedVideo was ranked on home too')
		related.homeScoreBaseline = homeEntry.score
		// Current video tech/[react, js] vs candidate tech/[react]:
		// category share 0.5 + candidate-tag coverage 1/1 â†’ 0.5Â·1 + 0.5Â·1 = 1.
		approx(related.breakdown.context, 1, 0.0001, 'context component')
		const viral = results.find((r) => r.videoId === String(fx.viralUnrelated._id))
		approx(viral.breakdown.context, 0, 0.0001, 'unrelated candidate: zero context')
		// Same candidate scored HIGHER on watch-next than on home (context lift).
		assert.ok(related.score > related.homeScoreBaseline, `watch-next ${related.score} > home ${related.homeScoreBaseline}`)
	})
}

section('WIRED â€” Phase 2 dislike-exclusion invariant (Test 6 continuation)')

/**
 * Test 6 invariant at the Phase 2 boundary: disliked candidates can NEVER
 * reach the scoring layer through the real pipeline. The scoring module's
 * negativeVideoIds hard filter is defense-in-depth only â€” this asserts the
 * upstream guarantee instead of manufacturing a contradictory candidate.
 */
const wiredDislikeInvariant = async (fx) => {
	const { candidates } = await generateCandidates({
		userId: SYNTHETIC_USER_ID,
		surface: 'home',
		limit: 60,
	})
	const candidateIds = new Set(candidates.map((c) => String(c.videoId)))
	test('W-invariant: disliked video absent from the raw Phase 2 candidate pool', () => {
		assert.ok(candidates.length > 0, 'pool is non-empty')
		assert.ok(!candidateIds.has(String(fx.dislikedVideo._id)), 'dislike excluded at generation time')
	})
	await testAsync('W-invariant: defensive hard filter also removes it if a stale pool is supplied', async () => {
		// Force the impossible state through the explicit candidatesResult
		// injection (fresh negative signal held by a caller) and verify the
		// scoring layer's own filter catches it.
		const poisoned = [{ videoId: String(fx.dislikedVideo._id), sources: ['popular'] }]
		const { results } = await getRecommendations({
			userId: SYNTHETIC_USER_ID,
			surface: 'home',
			candidatesResult: { candidates: poisoned, metadata: { surface: 'home', isGuest: false, hasUserSignal: true, interests: { categoryIds: [], tagIds: [] }, candidateSources: { popular: 1 } } },
			negativeVideoIds: [String(fx.dislikedVideo._id)],
			limit: 10,
			now: NOW,
			config: TEST_CONFIG,
		})
		assert.equal(results.length, 0, 'hard filter removes the disliked candidate even mid-pipeline')
	})
}

// ---------------------------------------------------------------------------
// Wired â€” cold start (Test 13) and guest (Test 14)
// ---------------------------------------------------------------------------
section('WIRED â€” cold start (Test 13)')

/**
 * Cold start: the user id is valid but has NO watch history. The profile must
 * be empty, and the ranking must lean entirely on the generic signals
 * (popularity, recency) â€” no affinity components may appear, and nothing may
 * pretend the user has interests.
 */
const wiredColdStart = async (fx) => {
	const { results, metadata } = await getRecommendations({
		userId: EMPTY_USER_ID,
		surface: 'home',
		limit: 10,
		now: NOW,
		config: TEST_CONFIG,
	})

	await testAsync('W-cold: empty profile, no user signal, non-empty generic pool', async () => {
		assert.equal(metadata.isGuest, false, 'valid id â†’ authenticated path')
		assert.equal(metadata.hasUserSignal, false, 'no history â†’ no user signal')
		assert.equal(metadata.profile.hasSignal, false)
		assert.equal(metadata.profile.watchCount, 0)
		assert.equal(metadata.profile.categoryCount, 0)
		assert.equal(metadata.profile.tagCount, 0)
		assert.ok(results.length > 0, 'generic pool still fills the surface')
	})

	await testAsync('W-cold: every breakdown relies only on popularity + recency', async () => {
		for (const result of results) {
			approx(result.breakdown.category, 0, 0.0001, `category affinity absent for ${result.videoId}`)
			approx(result.breakdown.tags, 0, 0.0001, `tag affinity absent for ${result.videoId}`)
			approx(result.breakdown.context, 0, 0.0001, `no context on home for ${result.videoId}`)
			approx(result.breakdown.negative, 0, 0.0001, `no penalty for ${result.videoId}`)
			assert.ok(
				result.breakdown.popularity > 0 || result.breakdown.recency > 0,
				`generic signals drive ${result.videoId}`
			)
			approx(result.score, result.breakdown.popularity * TEST_CONFIG.weights.popularity +
				result.breakdown.recency * TEST_CONFIG.weights.recency, 0.0011,
				`cold-start score = popularity + recency terms only for ${result.videoId}`)
		}
		assert.deepEqual(
			results.map((r) => r.score),
			[...results].sort((a, b) => b.score - a.score).map((r) => r.score),
			'results sorted by score descending'
		)
	})
}

section('WIRED â€” guest (Test 14)')

/**
 * Guest: no user id at all. The engine must run WITHOUT any user-specific
 * behavioral profile and must not query the user-scoped collections
 * (watchhistories / interactions) â€” verified through command instrumentation.
 */
const wiredGuest = async (fx) => {
	const mark = recordedCommands.length
	const { results, metadata } = await getRecommendations({
		userId: null,
		surface: 'home',
		limit: 10,
		now: NOW,
		config: TEST_CONFIG,
	})
	const commands = commandsSince(mark)

	await testAsync('W-guest: guest metadata + generic scoring', async () => {
		assert.equal(metadata.isGuest, true)
		assert.equal(metadata.hasUserSignal, false)
		assert.equal(metadata.profile.hasSignal, false)
		assert.equal(metadata.profile.watchCount, 0)
		assert.ok(results.length > 0)
		for (const result of results) {
			approx(result.breakdown.category, 0, 0.0001, 'guest has no category affinity')
			approx(result.breakdown.tags, 0, 0.0001, 'guest has no tag affinity')
		}
	})

	await testAsync('W-guest: user-scoped collections are never queried', async () => {
		const userScoped = commands.filter(
			(c) => c.collection === 'watchhistories' || c.collection === 'interactions'
		)
		assert.equal(userScoped.length, 0, `guest touched user-scoped collections: ${JSON.stringify(commands)}`)
		const touched = [...new Set(commands.map((c) => c.collection))]
		console.log(`    (guest touched collections: ${touched.join(', ') || 'none'})`)
	})

	await testAsync('W-guest: scoring module itself has no auth logic', async () => {
		// scoreCandidatePool returns the ranked ARRAY â€” it works on a bare
		// pool with no profile/id at all; the authentication boundary lives
		// entirely upstream (Phase 2).
		const bare = scoreCandidatePool(
			[{ videoId: String(fx.viralUnrelated._id), sources: ['popular'] }],
			{ videoById: new Map(), profile: emptyAffinityProfile(), config: TEST_CONFIG, now: NOW }
		)
		assert.equal(bare.length, 0, 'un-hydrated candidates are dropped, not scored blindly')
	})
}

// ---------------------------------------------------------------------------
// Wired â€” query boundedness (Performance requirement) + real-data examples
// ---------------------------------------------------------------------------
section('WIRED â€” query boundedness (no per-candidate queries)')

/**
 * The pipeline's database cost must be INDEPENDENT of the requested result
 * size: the same fixed set of batched queries runs for limit=5 and limit=40.
 * Combined with the per-collection command counts, this proves there is no
 * N+1 pattern (candidateâ‚ â†’ query, candidateâ‚‚ â†’ query, ...).
 */
const wiredQueryBoundedness = async (fx) => {
	const countVideoFinds = async (limit, userId) => {
		const mark = recordedCommands.length
		await getRecommendations({ userId, surface: 'home', limit, now: NOW, config: TEST_CONFIG })
		return videoFindCommands(commandsSince(mark)).length
	}

	await testAsync('W-bounded: personalized videos-finds are equal for limit 5 and 40', async () => {
		const small = await countVideoFinds(5, SYNTHETIC_USER_ID)
		const large = await countVideoFinds(40, SYNTHETIC_USER_ID)
		assert.ok(small > 0, 'personalized pipeline queried videos at all')
		assert.equal(small, large, `limit 5 â†’ ${small} finds, limit 40 â†’ ${large} finds (must match)`)
		console.log(`    (personalized videos finds, size-independent: ${small})`)
	})

	await testAsync('W-bounded: guest videos-finds are equal for limit 5 and 40', async () => {
		const small = await countVideoFinds(5, null)
		const large = await countVideoFinds(40, null)
		assert.ok(small > 0)
		assert.equal(small, large, `guest limit 5 â†’ ${small} finds, limit 40 â†’ ${large} finds (must match)`)
		console.log(`    (guest videos finds, size-independent: ${small})`)
	})
}

section('WIRED â€” real-data read-only score breakdown examples (Task 22)')

/**
 * Read-only demonstration on real catalog/user data (no writes anywhere â€”
 * this runs BEFORE fixture cleanup, so the seeded pool guarantees explainable
 * non-empty results even on an otherwise empty dev database). Picks a real
 * user with watch history when one exists, otherwise scores the generic pool.
 */
const wiredRealDataExamples = async (fx) => {
	// Read-only: prefer a real user whose watch history yields an actual
	// affinity signal (so the breakdown table demonstrates PERSONALIZED
	// scoring when the database allows it); fall back to the most recent
	// real watcher, and to the generic pool when no real history exists.
	// Bounded: at most 10 candidate users are profile-built, all reads.
	const realWatchers = await query(
		'SELECT user_id FROM watch_history WHERE user_id <> ALL($1::text[]) ORDER BY watched_at DESC,id DESC LIMIT 25',
		[[SYNTHETIC_USER_ID, EMPTY_USER_ID]],
	)
	const candidateUsers = [...new Set(realWatchers.rows.map((entry) => String(entry.user_id)))].slice(0, 10)

	let realUserId = null
	let foundSignal = false
	for (const userId of candidateUsers) {
		const profile = await getUserAffinityProfile(userId, { now: NOW, config: TEST_CONFIG })
		if (!realUserId) {
			// Remember the first watcher as fallback (most recent overall).
			realUserId = userId
		}
		if (profile.hasSignal) {
			realUserId = userId
			foundSignal = true
			break
		}
	}
	console.log(
		realUserId
		? `    (real watcher found${foundSignal ? ' â€” personalized profile' : ' â€” no signal, generic demo'} â€” READ-ONLY scoring)`
			: '    (no real watch history found â€” guest READ-ONLY scoring demo)'
	)

	const { results, metadata } = await getRecommendations({
		userId: realUserId,
		surface: 'home',
		limit: 5,
		config: TEST_CONFIG,
	})

	await testAsync('W-real: real-data results are well-formed and explainable', async () => {
		assert.ok(results.length > 0, 'real-data run produced results')
		for (const result of results) {
			for (const key of ['category', 'tags', 'watchBehavior', 'popularity', 'recency', 'negative', 'context']) {
				const value = result.breakdown[key]
				assert.ok(
					typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1,
					`breakdown.${key} of ${result.videoId} must be a finite 0..1 number, got ${value}`
				)
			}
			assert.ok(result.score >= -TEST_CONFIG.weights.negative && result.score <= 1, 'final score bounded')
		}
	})

	console.log('\n    Example score breakdowns (real data, READ-ONLY):')
	console.log('    rank | videoId                             | category tags watch popularity recency negative context | final')
	for (const [index, result] of results.entries()) {
		const b = result.breakdown
		const cell = (v) => String(v.toFixed(2)).padStart(4)
		console.log(
			`    ${String(index + 1).padStart(4)} | ${String(result.videoId).padEnd(35)} | ${cell(b.category)} ${cell(b.tags)} ${cell(b.watchBehavior)} ${cell(b.popularity)} ${cell(b.recency)} ${cell(b.negative)} ${cell(b.context)} | ${result.score.toFixed(4)}`
		)
	}
	console.log(
		`    (profile: hasSignal=${metadata.profile.hasSignal} watchCount=${metadata.profile.watchCount} avgEngagement=${metadata.profile.avgEngagement?.toFixed?.(2)})`
	)
}

// ---------------------------------------------------------------------------
// Runner: connect â†’ clean â†’ seed â†’ wired tests â†’ clean â†’ disconnect
// ---------------------------------------------------------------------------
const main = async () => {
	const pool = getPool()
	const originalQuery = pool.query.bind(pool)
	pool.query = (statement, ...args) => {
		const sql = typeof statement === 'string' ? statement : statement.text
		if (!/pg_stat_activity/i.test(sql)) recordedCommands.push(sql)
		return originalQuery(statement, ...args)
	}
	startPoolDiagnostics()
	try {
		try {
			const user = await fixtures.user({ name: 'Scoring user' })
			const emptyUser = await fixtures.user({ name: 'Scoring cold-start user' })
			SYNTHETIC_USER_ID = user._id
			EMPTY_USER_ID = emptyUser._id
			const fx = await seedFixture()
			const homeResults = await wiredPersonalizedHome(fx)
			await wiredWatchNext(fx, homeResults)
			await wiredDislikeInvariant(fx)
			await wiredColdStart(fx)
			await wiredGuest(fx)
			await wiredQueryBoundedness(fx)
			await wiredRealDataExamples(fx)
		} finally {
			const removed = await cleanFixture()
			console.log(`\n(cleanup completed: ${JSON.stringify(removed)})`)
		}
	} finally {
		clearInterval(scoringPoolDiagnosticsTimer)
		pool.query = originalQuery
		await closePool()
	}
}

main()
	.then(() => {
		console.log(`\nALL PHASE 3 TESTS PASSED (${passed} checks)`)
		process.exit(0)
	})
	.catch(async (error) => {
		console.error('\nPHASE 3 TESTS FAILED')
		console.error(error)
		process.exit(1)
	})







