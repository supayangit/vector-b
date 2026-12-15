import assert from 'node:assert/strict'
import { collectDashboardMetrics } from '../services/admin/dashboard.service.js'

const pending = []
const defer = (name) => (...args) => new Promise((resolve) => pending.push({ name, args, resolve }))

const resultPromise = collectDashboardMetrics({
  countUsers: defer('countUsers'),
  countVideos: defer('countVideos'),
  videoStatusBuckets: defer('videoStatusBuckets'),
  videoAggregateStats: defer('videoAggregateStats'),
  now: new Date('2026-12-15T00:00:00.000Z'),
})

assert.equal(pending.length, 8, 'all independent PostgreSQL reads start before any completes')
assert.deepEqual(pending.map(({ name }) => name), [
  'countUsers', 'countUsers', 'countUsers',
  'countVideos', 'videoStatusBuckets', 'countVideos', 'countVideos', 'videoAggregateStats',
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
}]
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
})
assert.deepEqual(result.data.growth, { usersThisWeek: 4, usersThisMonth: 8, videosThisWeek: 3, videosThisMonth: 5 })
assert.deepEqual(result.data.contentPipeline, {
  draft: 1, processing: 2, ready: 0, published: 7, archived: 0, failed: 0,
})
console.log('dashboard metrics parallel-query and response-contract assertions passed')
