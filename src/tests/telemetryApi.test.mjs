import assert from 'node:assert/strict'
import express from 'express'
import request from 'supertest'
import { closePool } from '../config/pg.js'
import { createPgFixtures } from './helpers/pgFixtures.mjs'
import { countTelemetry, findTelemetrySession } from '../repositories/telemetryRepository.js'
import telemetryRoutes from '../routes/telemetryRoutes.js'
import analyticsRoutes from '../routes/admin/analytics.routes.js'
import { dispatchHeartbeatWrite } from '../controllers/telemetryController.js'

const app = express()
app.use(express.json())
app.use('/api/telemetry', telemetryRoutes)
app.use('/api/admin/analytics', analyticsRoutes)
const send = (body, country) => {
  const req = request(app).post('/api/telemetry/heartbeat')
  if (country) req.set('cf-ipcountry', country)
  return req.send(body)
}
const fixtures = createPgFixtures('telemetry-api')
let assertions = 0
const check = (condition, message) => { assertions++; assert.ok(condition, message) }
const waitFor = async (fn, label) => {
  const until = Date.now() + 15000
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`timed out waiting for ${label}`)
}

try {
  let heartbeatFailureLog = ''
  await dispatchHeartbeatWrite(Promise.reject(Object.assign(new Error('connection to postgres://user:secret@db.example.neon.tech/x failed for user@example.com account 0123456789abcdef01234567'), { code: 'ECONNRESET' })), '0123456789abcdef01234567', (message) => { heartbeatFailureLog = message })
  check(heartbeatFailureLog.includes('code=ECONNRESET') && heartbeatFailureLog.includes('message=connection to [redacted-database-url]') && !/secret|db\.example|user@example|0123456789abcdef/.test(heartbeatFailureLog), 'heartbeat failure log retains a useful redacted error message')
  const user = await fixtures.user()
  const video = await fixtures.video(user._id, { title: `${fixtures.prefix} telemetry`, duration: 200 })
  const video2 = await fixtures.video(user._id, { title: `${fixtures.prefix} watch time`, duration: 400 })

  let response = await send({ sessionToken: 's1', currentTime: 10 })
  check(response.status === 400 && response.body.message === 'videoId is required', 'missing videoId returns the existing 400 validation response')
  response = await send({ videoId: 'not-an-objectid', sessionToken: 's1', currentTime: 10 })
  check(response.status === 400 && response.body.message === 'videoId must be a valid video id', 'malformed videoId returns 400')
  response = await send({ videoId: video._id, currentTime: 10 })
  check(response.status === 400 && response.body.message === 'sessionToken is required', 'missing session token returns 400')
  response = await send({ videoId: video._id, sessionToken: 's1', currentTime: -1 })
  check(response.status === 400 && response.body.message === 'currentTime must be a non-negative number of seconds', 'negative currentTime returns 400')
  response = await send({ videoId: video._id, sessionToken: 's1', currentTime: 10, deviceType: 'tv' })
  check(response.status === 400 && response.body.message.includes('deviceType'), 'invalid device type returns 400')

  const post = (token, currentTime, elapsed, extra = {}, country = 'BD') => send({ videoId: video._id, sessionToken: `${fixtures.prefix}-${token}`, currentTime, elapsed, ...extra }, country)
  for (const [time, resolution] of [[5,'480p'],[15,'720p'],[25,'1080p'],[35,'720p']]) await post('s1', time, 10, { resolution })
  for (const time of [5,15,25]) await post('s2', time, 10, { deviceType: 'mobile' }, 'US')
  for (const time of [5,15]) await post('s3', time, 10, { deviceType: 'tablet' })
  response = await post('s1', 25, 0)
  check(response.status === 204 && !response.text, 'valid heartbeat preserves the 204 empty response')

  const tokens = ['s1','s2','s3'].map((token) => `${fixtures.prefix}-${token}`)
  const sessions = await waitFor(async () => {
    const docs = await Promise.all(tokens.map((token) => findTelemetrySession(video._id, token)))
    const [first, second, third] = docs
    return first?.totalWatchTime === 40 && second?.totalWatchTime === 30 && third?.totalWatchTime === 20 ? docs : null
  }, 'three telemetry sessions')
  const [s1,s2,s3] = sessions
  check(s1.totalWatchTime === 40 && s1.user === null, 'guest session accumulates exact watch time without a user')
  check(s1.maxResolutionReached === '1080p' && s1.deviceType === 'desktop', 'highest resolution and desktop default are retained')
  check(s1.geo?.country === 'BD' && s1.heatmapBuckets['0'] === 1 && s1.heatmapBuckets['3'] === 1, 'first country and bucket membership are preserved')
  check(s2.totalWatchTime === 30 && s2.deviceType === 'mobile' && s2.geo?.country === 'US', 'mobile session aggregates and stores country')
  check(s3.totalWatchTime === 20 && s3.deviceType === 'tablet', 'tablet session aggregates exact watch time')
  check(await countTelemetry({ videoId: video._id }) === 3, 'three session tokens produce three rows')
  await post('s1', 25, 0)
  await waitFor(async () => (await findTelemetrySession(video._id, tokens[0]))?.totalWatchTime === 40, 'repeat heartbeat idempotency')

  const w1 = `${fixtures.prefix}-w1`, w2 = `${fixtures.prefix}-w2`
  for (const [elapsed, bufferingEvents] of [[4,0],[6,0],[500,0],[3,2]]) await send({ videoId: video2._id, sessionToken: w1, currentTime: 100, elapsed, bufferingEvents })
  const watchSession = await waitFor(async () => {
    const row = await findTelemetrySession(video2._id, w1)
    return row?.totalWatchTime === 43 && row.bufferingEventsCount === 2 ? row : null
  }, 'clamped watch-time aggregation')
  check(watchSession.totalWatchTime === 43 && watchSession.heatmapBuckets['10'] === 1, 'elapsed is capped and repeated interval is recorded once')
  await send({ videoId: video2._id, sessionToken: w2, currentTime: 300, elapsed: 10 })
  await waitFor(async () => await countTelemetry({ videoId: video2._id }) === 2, 'second token creates another session')
  check(await countTelemetry({ videoId: video2._id }) === 2, 'separate session tokens remain separate rows')

  // Admin analytics is intentionally excluded until Phase 7; only its
  // non-aggregation malformed-ID validation is exercised here.
  response = await request(app).get('/api/admin/analytics/video/not-an-objectid')
  check(response.status === 400 && response.body.success === false, 'analytics rejects malformed video IDs before aggregation')
  response = await request(app).get(`/api/admin/analytics/video/${'f'.repeat(24)}`)
  check(response.status === 404 && response.body.message === 'Video not found', 'unknown video returns 404 before excluded aggregation')

  console.log(`PostgreSQL telemetry API verification passed (${assertions} assertions; fixture rows cleaned).`)
} finally {
  await fixtures.cleanup()
  await closePool()
}
