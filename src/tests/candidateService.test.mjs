import assert from 'node:assert/strict'
import { closePool, getPool } from '../config/pg.js'
import { createPgFixtures } from './helpers/pgFixtures.mjs'
import { incrementVideoCounter, listVideosByIds } from '../repositories/videoRepository.js'
import { upsertWatchHistory } from '../repositories/watchHistoryRepository.js'
import { upsertInteraction } from '../repositories/interactionRepository.js'
import { FEED_SURFACES } from '../services/recommendation/recommendationCache.js'
import { generateCandidates, DEFAULT_CANDIDATE_LIMIT, MAX_CANDIDATE_LIMIT } from '../services/recommendation/candidateService.js'
import { getHomeFeedVideos } from '../services/video/homeFeedService.js'
import { getTrendingFeedVideos } from '../services/video/trendingFeedService.js'
import { getMostViewedFeedVideos } from '../services/video/mostViewedFeedService.js'
import { getRelatedVideos } from '../services/video/relatedVideoService.js'
import { getWatchHistoryVideosForUser } from '../services/watchHistoryService.js'
import { getInteractionVideos } from '../services/videoInteractionService.js'
import { getSavedVideosForUser } from '../services/saveService.js'

const fixtures = createPgFixtures('candidate-service')
let userId
let coldUserId
let fixture
let assertions = 0
const check = (condition, message) => { assertions++; assert.ok(condition, message) }

const createSeed = async () => {
  const cat1 = await fixtures.category({ name: 'Candidate Category One' })
  const cat2 = await fixtures.category({ name: 'Candidate Category Two' })
  const tag1 = await fixtures.tag({ name: 'Candidate Tag One' })
  const tag2 = await fixtures.tag({ name: 'Candidate Tag Two' })
  const tag3 = await fixtures.tag({ name: 'Candidate Tag Three' })
  const common = { status: 'published', description: 'PostgreSQL candidate fixture' }
  const watched1 = await fixtures.video(userId, { ...common, title: 'Candidate Watched One', categoryIds: [cat1._id], tagIds: [tag1._id, tag2._id] })
  const watched2 = await fixtures.video(userId, { ...common, title: 'Candidate Watched Two', categoryIds: [cat2._id], tagIds: [tag2._id, tag3._id] })
  const dedupVideo = await fixtures.video(userId, { ...common, title: 'Candidate Eligible A', categoryIds: [cat1._id], tagIds: [tag1._id, tag2._id, tag3._id] })
  const processingVideo = await fixtures.video(userId, { ...common, title: 'Candidate Processing', status: 'processing', categoryIds: [cat1._id], tagIds: [tag1._id] })
  const dislikedVideo = await fixtures.video(userId, { ...common, title: 'Candidate Disliked', categoryIds: [cat2._id], tagIds: [tag3._id] })
  await Promise.all([
    incrementVideoCounter(watched1._id, 'viewsCount', 500), incrementVideoCounter(watched2._id, 'viewsCount', 400),
    incrementVideoCounter(dedupVideo._id, 'viewsCount', 300), incrementVideoCounter(processingVideo._id, 'viewsCount', 99999),
    incrementVideoCounter(dislikedVideo._id, 'viewsCount', 1000000),
  ])
  await upsertWatchHistory({ userId, videoId: watched1._id, progress: 100, duration: 100, completed: true })
  await upsertWatchHistory({ userId, videoId: watched2._id, progress: 75, duration: 100 })
  await upsertInteraction({ userId, videoId: dislikedVideo._id, interaction: 'disliked' })
  await upsertInteraction({ userId, videoId: watched1._id, interaction: 'liked' })
  await fixtures.save(userId, watched2._id)
  fixture = { cat1, cat2, tag1, tag2, tag3, watched1, watched2, dedupVideo, processingVideo, dislikedVideo }
}

const testCandidateBehavior = async () => {
  const result = await generateCandidates({ userId, surface: 'home', limit: DEFAULT_CANDIDATE_LIMIT })
  check(result.metadata.isGuest === false && result.metadata.hasUserSignal === true, 'authenticated user with meaningful history has signal')
  check(result.metadata.interests.categoryIds.length === 2 && result.metadata.interests.tagIds.length === 3, 'two watched categories and three tags form interests')
  const dedup = result.candidates.find((candidate) => candidate.videoId === fixture.dedupVideo._id)
  check(Boolean(dedup), 'category/tag eligible video is a candidate')
  check(dedup.sources.includes('category') && dedup.sources.includes('tag') && dedup.sources.length === 2, 'duplicate candidate unions category and tag provenance')
  check(new Set(result.candidates.map((candidate) => candidate.videoId)).size === result.candidates.length, 'candidate IDs are unique across sources')
  check((result.metadata.candidateSources.category || 0) > 0 && (result.metadata.candidateSources.tag || 0) > 0, 'category and tag sources both contribute')

  const next = await generateCandidates({ userId, surface: 'watch-next', currentVideoId: fixture.watched1._id, limit: 20 })
  check(next.metadata.surface === 'watch-next' && !next.candidates.some((candidate) => candidate.videoId === fixture.watched1._id), 'watch-next preserves surface and excludes current video')
  check(next.candidates.length > 0, 'watch-next still returns eligible candidates')
  check(!result.candidates.some((candidate) => [fixture.watched1._id, fixture.watched2._id, fixture.dislikedVideo._id, fixture.processingVideo._id].includes(candidate.videoId)), 'watched, disliked and non-public videos are excluded')

  const cold = await generateCandidates({ userId: coldUserId, surface: 'home', limit: 20 })
  check(!cold.metadata.isGuest && !cold.metadata.hasUserSignal && cold.candidates.length > 0, 'authenticated user without history receives cold-start candidates')
  check(Object.keys(cold.metadata.candidateSources).every((source) => ['popular','recent'].includes(source)), 'cold-start uses only popular/recent sources')
  const guest = await generateCandidates({ userId: null, surface: 'home', limit: 30 })
  check(guest.metadata.isGuest && !guest.metadata.hasUserSignal && guest.candidates.length > 0, 'guest receives a non-empty cold-start pool')

  const small = await generateCandidates({ userId, surface: 'home', limit: 5 })
  const huge = await generateCandidates({ userId, surface: 'home', limit: 100000 })
  check(small.candidates.length >= 1 && small.candidates.length <= 5, 'small candidate limit is respected')
  check(huge.candidates.length <= MAX_CANDIDATE_LIMIT, 'absurd limit clamps to maximum')
  const invalidSurface = await generateCandidates({ userId, surface: 'bogus-surface', limit: 10 })
  check(invalidSurface.metadata.surface === FEED_SURFACES.HOME && invalidSurface.candidates.length > 0, 'invalid surface falls back to home')
  check(result.candidates.length <= MAX_CANDIDATE_LIMIT, 'default candidate set respects the hard cap')

  const ids = result.candidates.map((candidate) => candidate.videoId)
  const rows = await listVideosByIds(ids, { publishedOnly: true })
  check(rows.every((video) => ['published','ready'].includes(video.status)), 'candidate hydration returns only public statuses')
}

const testSqlBoundedness = async () => {
  const pool = getPool()
  const original = pool.query.bind(pool)
  const sql = []
  pool.query = (query, ...args) => {
    sql.push(typeof query === 'string' ? query : query.text)
    return original(query, ...args)
  }
  try {
    await generateCandidates({ userId, surface: 'home', limit: DEFAULT_CANDIDATE_LIMIT })
    const videoSelects = sql.filter((statement) => /^\s*SELECT/i.test(statement) && /FROM\s+videos\s+v/i.test(statement) && !/count\s*\(/i.test(statement))
    check(videoSelects.length >= 1 && videoSelects.length <= 5, 'personalized generation uses 1–5 bounded video SELECTs')
    check(videoSelects.every((statement) => /\bLIMIT\s+\$\d+/i.test(statement) || /\bv\.id\s*=\s*ANY\(\$\d+::text\[\]\)/i.test(statement)), `every candidate video SELECT is bounded by LIMIT or a parameterized ID set (${videoSelects.filter((statement) => !/\bLIMIT\s+\$\d+/i.test(statement) && !/\bv\.id\s*=\s*ANY\(\$\d+::text\[\]\)/i.test(statement)).length} unbounded)`)

    sql.length = 0
    await generateCandidates({ userId: null, surface: 'home', limit: 30 })
    check(!sql.some((statement) => /FROM\s+(watch_history|interactions)\b/i.test(statement)), 'guest candidate path does not read personal signal tables')
  } finally {
    pool.query = original
  }
}

const explain = async (statement, params = [], { disableSort = false, disableNestLoop = false } = {}) => {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query('SET LOCAL enable_seqscan=off')
    if (disableSort) await client.query('SET LOCAL enable_sort=off')
    if (disableNestLoop) await client.query('SET LOCAL enable_nestloop=off')
    const { rows } = await client.query(`EXPLAIN (FORMAT JSON) ${statement}`, params)
    await client.query('ROLLBACK')
    const indexes = []
    const visit = (plan) => {
      if (!plan || typeof plan !== 'object') return
      if (plan['Index Name']) indexes.push(plan['Index Name'])
      for (const value of Object.values(plan)) if (Array.isArray(value)) value.forEach(visit); else if (value && typeof value === 'object') visit(value)
    }
    visit(rows[0]['QUERY PLAN'][0].Plan)
    return indexes
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally { client.release() }
}

const testIndexes = async () => {
  const tagIndexes = await explain('SELECT v.id FROM videos v JOIN video_tags vt ON vt.video_id=v.id WHERE v.status=ANY($1::text[]) AND vt.tag_id=ANY($2::text[]) ORDER BY v.stats_views_count DESC LIMIT 30', [['published','ready'],[fixture.tag1._id,fixture.tag2._id]], { disableNestLoop: true })
  check(tagIndexes.some((name) => ['video_tags_tag_id_idx', 'video_tags_video_id_position_key', 'video_tags_pkey'].includes(name)), `tag candidate SQL uses an indexed tag relationship in the planner-selected join direction (${tagIndexes})`)
  // The test database is intentionally tiny, so PostgreSQL can prefer a
  // status-only bitmap index followed by a sort. Disable explicit sorts here
  // to verify that the matching compound index can satisfy the feed order.
  const popularIndexes = await explain("SELECT id FROM videos WHERE status='published' ORDER BY stats_views_count DESC,created_at DESC LIMIT 30", [], { disableSort: true })
  check(popularIndexes.includes('videos_popular_feed_idx'), `popularity SQL uses the compound feed index (${popularIndexes})`)
  const categoryIndexes = await explain('SELECT v.id FROM videos v JOIN video_categories vc ON vc.video_id=v.id WHERE v.status=ANY($1::text[]) AND vc.category_id=ANY($2::text[]) ORDER BY v.stats_views_count DESC LIMIT 30', [['published','ready'],[fixture.cat1._id,fixture.cat2._id]], { disableNestLoop: true })
  check(categoryIndexes.some((name) => ['video_categories_category_id_idx', 'video_categories_video_id_position_key', 'video_categories_pkey'].includes(name)), `category candidate SQL uses an indexed category relationship in the planner-selected join direction (${categoryIndexes})`)
  const historyIndexes = await explain('SELECT video_id FROM watch_history WHERE user_id=$1 ORDER BY watched_at DESC LIMIT 30', [userId])
  check(historyIndexes.includes('watch_history_user_watched_at_idx'), `watch history SQL uses its user/time index (${historyIndexes})`)
  const interactionIndexes = await explain("SELECT video_id FROM interactions WHERE user_id=$1 AND interaction='disliked' LIMIT 200", [userId])
  check(interactionIndexes.some((name) => name.includes('interactions_user_id_video_id_key')), `dislike SQL uses the unique user/video index (${interactionIndexes})`)
}

const testServiceRegression = async () => {
  const home = await getHomeFeedVideos({})
  check(Array.isArray(home.videos) && home.videos.length > 0 && home.totalItems >= home.videos.length, 'home feed returns bounded videos')
  const search = await getHomeFeedVideos({ search: home.videos[0].title.split(' ')[0] })
  check(search.totalItems > 0, 'home feed search finds the fixture')
  check(Array.isArray((await getTrendingFeedVideos({ limit: 10 })).videos), 'trending feed returns a video array')
  const popular = await getMostViewedFeedVideos({ limit: 10 })
  check(Array.isArray(popular.videos) && popular.videos.length > 0, 'most-viewed feed returns videos')
  const related = await getRelatedVideos(fixture.watched1._id)
  check(Array.isArray(related.videos) && !related.videos.some((video) => String(video._id ?? video.id) === fixture.watched1._id), 'related feed excludes the current video')
  const history = await getWatchHistoryVideosForUser(userId)
  check(history.success && Array.isArray(history.data), 'watch history service returns a data array')
  const likes = await getInteractionVideos({ userId, type: 'liked' })
  check(likes.success && Array.isArray(likes.data), 'likes service returns a data array')
  const saves = await getSavedVideosForUser({ userId })
  check(Array.isArray(saves.videos), 'saved videos service returns a video array')
}

try {
  const user = await fixtures.user({ name: 'Candidate User' })
  const coldUser = await fixtures.user({ name: 'Candidate Cold User' })
  userId = user._id
  coldUserId = coldUser._id
  await createSeed()
  await testCandidateBehavior()
  await testSqlBoundedness()
  await testIndexes()
  await testServiceRegression()
  console.log(`PostgreSQL candidate service verification passed (${assertions} assertions; fixtures cleaned).`)
} finally {
  await fixtures.cleanup()
  await closePool()
}
