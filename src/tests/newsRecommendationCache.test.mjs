import test from 'node:test'
import assert from 'node:assert/strict'
import { newsRecommendationServingInternals } from '../services/recommendation/newsRecommendationServingService.js'
import { FEED_SURFACES, buildUserFeedKey } from '../services/recommendation/recommendationCache.js'

test('news cache subjects isolate each authenticated and guest identity without exposing IDs', () => {
  const { cacheSubjectFor } = newsRecommendationServingInternals
  const guestA = cacheSubjectFor({ anonymousId: 'guest-a-private-uuid' })
  const guestB = cacheSubjectFor({ anonymousId: 'guest-b-private-uuid' })
  const userA = cacheSubjectFor({ userId: 'user-a-private-id' })
  assert.notEqual(guestA, guestB)
  assert.notEqual(userA, guestA)
  assert.doesNotMatch(guestA, /guest-a-private-uuid/)
  assert.doesNotMatch(userA, /user-a-private-id/)
  assert.match(buildUserFeedKey(guestA, FEED_SURFACES.NEWS), /:news$/)
})

test('cached news payloads accept only the current version and string quote IDs', () => {
  const { isNewsPayload } = newsRecommendationServingInternals
  assert.equal(isNewsPayload({ v: 1, quoteIds: ['quote-id'] }), true)
  assert.equal(isNewsPayload({ v: 1, quoteIds: [null] }), false)
  assert.equal(isNewsPayload({ v: 0, quoteIds: [] }), false)
})
