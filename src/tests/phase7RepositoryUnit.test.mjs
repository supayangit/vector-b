import assert from 'node:assert/strict'
import { getVideoAnalytics } from '../repositories/telemetryRepository.js'
import { getCategoryVelocity } from '../repositories/watchHistoryRepository.js'

const analyticsCalls = []
const analyticsRows = [
  [{ unique_sessions: 2, average_watch_time: '12.3', total_buffering_events: '4' }],
  [{ device_type: 'desktop', count: 1 }, { device_type: 'tablet', count: 1 }],
  [{ country: 'US', count: 2 }],
  [{ _id: 1, sessions: 2 }, { _id: 2, sessions: 1 }],
  [{ max_resolution_reached: '720p' }, { max_resolution_reached: '1080p' }],
]
const analyticsExecutor = {
  query: async (sql, values) => {
    analyticsCalls.push({ sql, values })
    return { rows: analyticsRows[analyticsCalls.length - 1] }
  },
}
const analytics = await getVideoAnalytics('video-marker', analyticsExecutor)
assert.deepEqual(analytics, {
  uniqueSessions: 2,
  averageWatchTime: 12.3,
  totalBufferingEvents: 4,
  devices: { desktop: 1, tablet: 1 },
  countries: [{ country: 'US', viewers: 2 }],
  buckets: [{ _id: 1, sessions: 2 }, { _id: 2, sessions: 1 }],
  resolutionsReached: ['720p', '1080p'],
})
assert.equal(analyticsCalls.length, 5)
for (const call of analyticsCalls) assert.deepEqual(call.values, ['video-marker'], 'analytics SQL parameterizes its video id')
assert.match(analyticsCalls[0].sql, /round\(COALESCE\(avg\(total_watch_time\),0\),1\)/i)
assert.match(analyticsCalls[2].sql, /geo->>'country' <> ''/)
assert.match(analyticsCalls[2].sql, /jsonb_typeof\(geo->'country'\) = 'string'/)
assert.doesNotMatch(analyticsCalls[2].sql, /LIMIT|ORDER BY/i, 'controller applies Mongo-compatible locale ordering and top-ten truncation')
assert.match(analyticsCalls[3].sql, /jsonb_each_text[\s\S]*GROUP BY bucket_id/i)
assert.match(analyticsCalls[3].sql, /kv\.key::numeric[\s\S]*numeric_id::int/)

const since = new Date('2026-11-20T00:00:00.000Z')
const velocityCalls = []
const velocityExecutor = {
  query: async (sql, values) => {
    velocityCalls.push({ sql, values })
    return velocityCalls.length === 1
      ? { rows: [{ _id: 'category-a', recent_view_count: 7 }] }
      : { rows: [
          { _id: 'category-a', name: 'A', slug: 'a', usageCount: 3, isActive: true, isSticky: true, priorityIndex: 4 },
          { _id: 'category-b', name: 'B', slug: 'b', usageCount: 0, isActive: true, isSticky: false, priorityIndex: 0 },
        ] }
  },
}
const categories = await getCategoryVelocity(since, velocityExecutor)
assert.deepEqual(categories.map(({ id, recentViewCount, isSticky }) => ({ id, recentViewCount, isSticky })), [
  { id: 'category-a', recentViewCount: 7, isSticky: true },
  { id: 'category-b', recentViewCount: 0, isSticky: false },
])
assert.deepEqual(velocityCalls[0].values, [since])
assert.match(velocityCalls[0].sql, /watch_history wh[\s\S]*JOIN videos v[\s\S]*JOIN video_categories vc[\s\S]*GROUP BY vc\.category_id/i)
assert.match(velocityCalls[0].sql, /wh\.watched_at >= \$1/)
assert.match(velocityCalls[1].sql, /WHERE c\.is_active = true/)
assert.deepEqual(velocityCalls[1].values ?? [], [])

console.log('Phase 7 repository unit assertions passed')
