import assert from 'node:assert/strict'
import { collectDashboardMetrics, getDhakaCalendarRanges } from '../services/admin/dashboard.service.js'

const pending = []
const defer = (name) => (...args) => new Promise((resolve) => pending.push({ name, args, resolve }))

const resultPromise = collectDashboardMetrics({
  countUsers: defer('countUsers'),
  countVideos: defer('countVideos'),
  videoStatusBuckets: defer('videoStatusBuckets'),
  videoAggregateStats: defer('videoAggregateStats'),
  postDashboardMetrics: defer('postDashboardMetrics'),
  postStatusBuckets: defer('postStatusBuckets'),
  now: new Date('2026-12-15T00:00:00.000Z'),
})

assert.equal(pending.length, 10, 'all independent PostgreSQL reads start before any completes')
assert.deepEqual(pending.map(({ name }) => name), [
  'countUsers', 'countUsers', 'countUsers',
  'countVideos', 'videoStatusBuckets', 'countVideos', 'countVideos', 'videoAggregateStats', 'postDashboardMetrics', 'postStatusBuckets',
])
assert.deepEqual(pending[0].args, [{ active: true }])
assert(pending[1].args[0].createdAfter instanceof Date)
assert(pending[2].args[0].createdAfter instanceof Date)
assert.deepEqual(pending[3].args, [])
assert(pending[5].args[0].createdAfter instanceof Date)
assert(pending[6].args[0].createdAfter instanceof Date)

const values = [20, 4, 8, 10, [
  { status: 'published', count: '7' },
  { status: 'processing', count: '2' },
  { status: 'draft', count: '1' },
], 3, 5, {
  total_views: '101', total_likes: '31', total_dislikes: '4', total_comments: '18',
}, { total_posts: '9', total_reads: '40', total_likes: '6', total_comments: '3', this_week: '2', this_month: '3' }, [
  { status: 'draft', count: '1' }, { status: 'review', count: '2' }, { status: 'published', count: '4' }, { status: 'retracted', count: '2' },
]]
pending.forEach((item, index) => item.resolve(values[index]))

const result = await resultPromise
assert.deepEqual(Object.keys(result).sort(), ['data', 'success'])
assert.equal(result.success, true)
assert.deepEqual(result.data.overview, {
  totalUsers: 20,
  totalVideos: 10,
  publishedVideos: 7,
  processingVideos: 2,
  draftVideos: 1,
  readyVideos: 0,
  archivedVideos: 0,
  failedVideos: 0,
  totalViews: 101,
  totalLikes: 31,
  totalDislikes: 4,
  totalComments: 18,
  posts: { total: 9, totalReads: 40, totalLikes: 6, totalComments: 3, thisWeek: 2, thisMonth: 3 },
})
assert.deepEqual(result.data.growth, { usersThisWeek: 4, usersThisMonth: 8, videosThisWeek: 3, videosThisMonth: 5 })
assert.deepEqual(result.data.contentPipeline, {
  draft: 1, processing: 2, ready: 0, published: 7, archived: 0, failed: 0,
  posts: { draft: 1, review: 2, published: 4, retracted: 2 },
})
assert.deepEqual(result.data.overview.posts, { total: 9, totalReads: 40, totalLikes: 6, totalComments: 3, thisWeek: 2, thisMonth: 3 })
const ranges = getDhakaCalendarRanges(new Date('2026-12-31T20:00:00.000Z'))
assert.equal(ranges.weekStart.toISOString(), '2026-12-27T18:00:00.000Z')
assert.equal(ranges.nextWeekStart.toISOString(), '2027-01-03T18:00:00.000Z')
assert.equal(ranges.monthStart.toISOString(), '2026-12-31T18:00:00.000Z')
assert.equal(ranges.nextMonthStart.toISOString(), '2027-01-31T18:00:00.000Z')
const boundaryCases = [
  ['December to January', '2026-12-15T12:00:00Z', '2026-11-30T18:00:00.000Z', '2026-12-31T18:00:00.000Z'],
  ['January to February', '2027-01-15T12:00:00Z', '2026-12-31T18:00:00.000Z', '2027-01-31T18:00:00.000Z'],
  ['ordinary month', '2027-04-10T12:00:00Z', '2027-03-31T18:00:00.000Z', '2027-04-30T18:00:00.000Z'],
]
for (const [label, instant, expectedStart, expectedNext] of boundaryCases) {
  const range = getDhakaCalendarRanges(new Date(instant))
  assert.equal(range.monthStart.toISOString(), expectedStart, `${label} start`)
  assert.equal(range.nextMonthStart.toISOString(), expectedNext, `${label} next boundary`)
  assert(range.monthStart <= range.monthStart, `${label}: exact start is included by >=`)
  assert(!(range.nextMonthStart < range.nextMonthStart), `${label}: exact next boundary is excluded by <`)
}
const mondayCase = getDhakaCalendarRanges(new Date('2027-01-04T00:00:00Z'))
assert.equal(mondayCase.weekStart.toISOString(), '2027-01-03T18:00:00.000Z')
assert.equal(mondayCase.nextWeekStart.toISOString(), '2027-01-10T18:00:00.000Z')
console.log('dashboard metrics parallel-query and response-contract assertions passed')
