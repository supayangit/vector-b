import assert from 'node:assert/strict'
import { createPgFixtures } from './helpers/pgFixtures.mjs'
import { getPool, closePool, withTransaction } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { searchVideos, videoAggregateStats, videoStatusBuckets } from '../repositories/videoRepository.js'

const fixtures = createPgFixtures('phase7-aggregation')
const pool = getPool()
const originalPoolQuery = pool.query.bind(pool)
let activeOracleCase = 'fixture/setup'
pool.query = (...args) => {
  const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text || ''
  const operation = /count\s*\(/i.test(sql) ? 'count' : /from\s+videos/i.test(sql) ? 'search' : 'other'
  const startedAt = performance.now()
  const before = { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }
  return originalPoolQuery(...args).then((result) => {
    if (activeOracleCase !== 'fixture/setup') console.log(`[oracle-query] PASS case=${activeOracleCase} operation=${operation} elapsedMs=${(performance.now() - startedAt).toFixed(1)} pool=${JSON.stringify(before)}`)
    return result
  }, (error) => {
    if (activeOracleCase !== 'fixture/setup') console.error(`[oracle-query] FAIL case=${activeOracleCase} operation=${operation} elapsedMs=${(performance.now() - startedAt).toFixed(1)} pool=${JSON.stringify(before)} error=${String(error?.code || error?.name || 'Error')}:${String(error?.message || '').replace(/\s+/g, ' ').slice(0, 180)}`)
    throw error
  })
}
const records = []
let cleaned = false

// Independent reference for the historical Mongo $regexMatch / weighted score
// / sort / facet behavior. Fixture timestamps are distinct; historical tie
// ordering was unspecified and is documented separately in the map.
const oracle = (items, { search = '', sort = 'relevance', duration = 'all', limit = 48, page = 1, categoryId } = {}) => {
  const regex = new RegExp(String(search || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  const ranges = {
    'under-3': (d) => d > 0 && d < 180,
    '3-to-5': (d) => d >= 180 && d < 360,
    '6-plus': (d) => d >= 360,
  }
  const matched = items.flatMap((item) => {
    if (categoryId && !item.categoryIds.some((x) => String(x._id || x) === String(categoryId))) return []
    if (item.status !== 'published' || (ranges[duration] && !ranges[duration](item.duration))) return []
    const fields = [item.title || '', item.description || '', ...item.categoryIds.map((x) => x.name || ''), ...item.tagIds.map((x) => x.name || '')]
    const [titleMatch, descriptionMatch, ...joined] = [item.title || '', item.description || '', ...item.categoryIds.map((x) => x.name || ''), ...item.tagIds.map((x) => x.name || '')].map((value) => regex.test(value))
    const categoryMatch = joined.slice(0, item.categoryIds.length).some(Boolean)
    const tagMatch = joined.slice(item.categoryIds.length).some(Boolean)
    const score = (titleMatch ? 100 : 0) + (categoryMatch ? 50 : 0) + (tagMatch ? 30 : 0) + (descriptionMatch ? 10 : 0)
    if (!score) return []
    return [{ ...item, score, _fields: fields }]
  })
  const ordered = matched.sort((a, b) => {
    if (sort === 'newest') return b.createdAt - a.createdAt
    if (sort === 'oldest') return a.createdAt - b.createdAt
    if (sort === 'most-viewed') return b.stats.viewsCount - a.stats.viewsCount || b.createdAt - a.createdAt
    return b.score - a.score || b.createdAt - a.createdAt
  })
  const offset = (page - 1) * limit
  return { ids: ordered.slice(offset, offset + limit).map((x) => x._id), total: ordered.length }
}

try {
  // Regression for the formerly over-bound count query: the same SQL filter
  // parameters must be passed to both SELECT and COUNT statements.
  const calls = []
  const fakeExecutor = { query: async (sql, values) => {
    calls.push({ sql, values })
    return { rows: sql.includes('count(*)') ? [{ count: 0 }] : [] }
  } }
  await searchVideos({ search: 'needle%_\\.*', page: 1, limit: 8 }, fakeExecutor)
  const countCall = calls.find((call) => call.sql.includes('count(*)'))
  assert(countCall, 'search executes total count')
  assert.equal(countCall.values.length, 1, 'count binds exactly its one referenced search parameter')
  assert.match(countCall.sql, /\$1/)
  assert.doesNotMatch(countCall.sql, /AND\s+OR/, 'search alternatives remain inside one parenthesized OR expression')
  assert.match(countCall.sql, /OR EXISTS[\s\S]*OR EXISTS/, 'search includes category and tag joins')
  assert.equal(countCall.values[0], '%needle\\%\\_\\\\.*%')
  const listCall = calls.find((call) => call.sql.includes('LIMIT'))
  assert.equal(listCall.values.at(-2), 8, 'search list binds requested page size')
  await searchVideos({ search: 'needle', page: 3, limit: 1000 }, fakeExecutor)
  const cappedListCall = calls.filter((call) => call.sql.includes('LIMIT')).at(-1)
  assert.equal(cappedListCall.values.at(-2), 100, 'repository enforces its 100-item maximum')

  const owner = await fixtures.user({ name: 'search owner' })
  const category = await fixtures.category({ name: 'Search Category' })
  const tag = await fixtures.tag({ name: 'Search Tag' })
  const baselineBuckets = await videoStatusBuckets()
  const baselineStats = await videoAggregateStats()
  const source = [
    { title: 'Needle title', description: 'plain', duration: 30, status: 'published', categoryIds: [category._id], tagIds: [tag._id], viewsCount: 2, likesCount: 3, dislikesCount: 4, commentsCount: 5 },
    { title: 'plain title', description: 'needle details', duration: 200, status: 'published', categoryIds: [category._id], tagIds: [], viewsCount: 9 },
    { title: 'plain title', description: 'plain', duration: 360, status: 'published', categoryIds: [], tagIds: [tag._id], viewsCount: 5 },
    { title: 'Needle draft', description: 'needle', duration: 20, status: 'draft', categoryIds: [category._id], tagIds: [tag._id], viewsCount: 100 },
    { title: 'percent % underscore _ slash \\ Caf\u00e9 cr\u00e8me', description: 'literal .* + ?', duration: 0, status: 'published', categoryIds: [category._id], tagIds: [], viewsCount: 1 },
    ...['processing', 'ready', 'archived', 'failed'].map((status) => ({ title: `${status} marker`, description: '', duration: 20, status, categoryIds: [category._id], tagIds: [], viewsCount: 0 })),
  ]
  const fixtureIds = source.map(() => generateId())
  const fixtureSlugs = source.map((_, index) => `${fixtures.prefix}-search-${index}-${generateId()}`)
  const fixtureTitles = source.map((item) => `${fixtures.prefix} ${item.title}`)
  const fixtureCreatedAt = source.map((_, index) => new Date((index + 1) * 1000))
  await withTransaction(async (tx) => {
    await tx.query(`
      INSERT INTO videos(id,title,slug,description,uploader_id,duration,status,
        stats_views_count,stats_likes_count,stats_dislikes_count,stats_comments_count,created_at)
      SELECT * FROM unnest($1::text[],$2::text[],$3::text[],$4::text[],$5::text[],
        $6::numeric[],$7::text[],$8::integer[],$9::integer[],$10::integer[],$11::integer[],$12::timestamptz[])
        AS fixture(id,title,slug,description,uploader_id,duration,status,views,likes,dislikes,comments,created_at)
    `, [
      fixtureIds, fixtureTitles, fixtureSlugs, source.map((item) => item.description),
      source.map(() => owner._id), source.map((item) => item.duration), source.map((item) => item.status),
      source.map((item) => item.viewsCount), source.map((item) => item.likesCount || 0),
      source.map((item) => item.dislikesCount || 0), source.map((item) => item.commentsCount || 0), fixtureCreatedAt,
    ])
    const categoryVideoIds = source.flatMap((item, index) => item.categoryIds.length ? [fixtureIds[index]] : [])
    const tagVideoIds = source.flatMap((item, index) => item.tagIds.length ? [fixtureIds[index]] : [])
    if (categoryVideoIds.length) {
      await tx.query('INSERT INTO video_categories(video_id,category_id,position) SELECT video_id,$2,0 FROM unnest($1::text[]) AS f(video_id)', [categoryVideoIds, category._id])
      await tx.query('UPDATE categories SET usage_count=usage_count+$2 WHERE id=$1', [category._id, categoryVideoIds.length])
    }
    if (tagVideoIds.length) {
      await tx.query('INSERT INTO video_tags(video_id,tag_id,position) SELECT video_id,$2,0 FROM unnest($1::text[]) AS f(video_id)', [tagVideoIds, tag._id])
      await tx.query('UPDATE tags SET usage_count=usage_count+$2 WHERE id=$1', [tag._id, tagVideoIds.length])
    }
  })
  for (let index = 0; index < source.length; index++) {
    const item = source[index]
    fixtures.track('videos', { _id: fixtureIds[index] })
    records.push({ ...item, _id: fixtureIds[index], title: fixtureTitles[index], slug: fixtureSlugs[index], uploaderId: owner._id, createdAt: fixtureCreatedAt[index], stats: { viewsCount: item.viewsCount } })
  }
  const actualFixtureRows = records.map((item) => ({ ...item, categoryIds: item.categoryIds.length ? [{ _id: category._id, name: category.name }] : [], tagIds: item.tagIds.length ? [{ _id: tag._id, name: tag.name }] : [] }))
  const cases = [
    { name: 'needle default relevance', options: { search: 'needle' } },
    { name: 'mixed-case search', options: { search: 'NEEDLE' } },
    { name: 'empty search', options: { search: '' } },
    { name: 'literal percent', options: { search: '%' } },
    { name: 'literal underscore', options: { search: '_' } },
    { name: 'literal backslash', options: { search: '\\' } },
    { name: 'literal regex dot-star', options: { search: '.*' } },
    { name: 'literal plus', options: { search: '+' } },
    { name: 'literal question mark', options: { search: '?' } },
    { name: 'category name match', options: { search: 'Search Category' } },
    { name: 'tag name match', options: { search: 'Search Tag' } },
    { name: 'accented literal', options: { search: 'Caf\u00e9' } },
    { name: 'uppercase accented literal', options: { search: 'CAF\u00c9' } },
    { name: 'unfiltered marker title', options: { search: fixtures.prefix, category: false } },
    { name: 'very long no-match term', options: { search: 'x'.repeat(300) } },
    { name: 'under three minutes', options: { search: 'needle', duration: 'under-3' } },
    { name: 'three to six minutes', options: { search: 'needle', duration: '3-to-5' } },
    { name: 'six minutes and over', options: { search: 'needle', duration: '6-plus' } },
    { name: 'newest sort', options: { search: 'needle', sort: 'newest' } },
    { name: 'oldest sort', options: { search: 'needle', sort: 'oldest' } },
    { name: 'most-viewed sort', options: { search: 'needle', sort: 'most-viewed' } },
    { name: 'first page', options: { search: 'needle', page: 1, limit: 1 } },
    { name: 'middle page', options: { search: 'needle', page: 2, limit: 1 } },
    { name: 'empty page', options: { search: 'needle', page: 9, limit: 1 } },
    { name: 'maximum repository page size', options: { search: 'needle', page: 1, limit: 100 } },
  ]
  assert.equal(cases.length, 25, 'the original 25 oracle cases remain present')
  const caseFailures = []
  for (const { name, options } of cases) {
    activeOracleCase = name
    const startedAt = performance.now()
    try {
      const { category: useCategory, ...searchOptions } = options
      const expected = oracle(actualFixtureRows, { ...searchOptions, categoryId: useCategory === false ? undefined : category._id })
      const actual = await searchVideos({ ...searchOptions, category: useCategory === false ? undefined : category.slug, limit: Math.min(options.limit || 48, 100) })
      assert.deepEqual(actual.videos.map((x) => x._id), expected.ids, `search ordering oracle ${name}`)
      assert.equal(actual.total, expected.total, `search total oracle ${name}`)
      console.log(`[oracle] PASS ${name} elapsedMs=${(performance.now() - startedAt).toFixed(1)}`)
    } catch (error) {
      const elapsedMs = (performance.now() - startedAt).toFixed(1)
      caseFailures.push({ name, error })
      const difference = String(error?.message || error).replace(/\b[0-9a-f]{24}\b/gi, '[redacted-id]')
      console.error(`[oracle] FAIL ${name} elapsedMs=${elapsedMs} difference=${difference}`)
    }
  }
  assert.equal(caseFailures.length, 0, `oracle differences: ${caseFailures.map(({ name }) => name).join(', ') || 'none'}`)

  const withFixtureBuckets = await videoStatusBuckets()
  const withFixtureStats = await videoAggregateStats()
  const baseBucketCounts = Object.fromEntries(baselineBuckets.map((row) => [row.status, Number(row.count)]))
  const fixtureBucketCounts = Object.fromEntries(withFixtureBuckets.map((row) => [row.status, Number(row.count)]))
  assert.equal((fixtureBucketCounts.published || 0) - (baseBucketCounts.published || 0), 4, 'published bucket counts the four published marker videos')
  assert.equal((fixtureBucketCounts.draft || 0) - (baseBucketCounts.draft || 0), 1, 'draft bucket counts its marker video')
  for (const status of ['processing', 'ready', 'archived', 'failed']) assert.equal((fixtureBucketCounts[status] || 0) - (baseBucketCounts[status] || 0), 1, `${status} bucket includes its marker row`)
  assert.equal(Number(withFixtureStats.total_views) - Number(baselineStats.total_views), source.reduce((sum, item) => sum + item.viewsCount, 0), 'aggregate views include fixture values')
  assert.equal(Number(withFixtureStats.total_likes) - Number(baselineStats.total_likes), 3, 'aggregate likes include fixture values')
  assert.equal(Number(withFixtureStats.total_dislikes) - Number(baselineStats.total_dislikes), 4, 'aggregate dislikes include fixture values')
  assert.equal(Number(withFixtureStats.total_comments) - Number(baselineStats.total_comments), 5, 'aggregate comments include fixture values')
  await fixtures.cleanup()
  const afterBuckets = await videoStatusBuckets()
  const afterStats = await videoAggregateStats()
  const bucketCounts = (rows) => Object.fromEntries(rows.map((row) => [row.status, Number(row.count)]))
  assert.deepEqual(bucketCounts(baselineBuckets), bucketCounts(afterBuckets), 'dashboard buckets return to their shared-database baseline')
  for (const key of ['total_views', 'total_likes', 'total_dislikes', 'total_comments']) assert.equal(Number(baselineStats[key]), Number(afterStats[key]), `aggregate ${key} returns to baseline`)
  assert(await fixtures.assertNoLeftovers())
  cleaned = true
  console.log('Phase 7 search/dashboard oracle assertions passed')
} finally {
  if (!cleaned) await fixtures.cleanup()
  await closePool()
}
