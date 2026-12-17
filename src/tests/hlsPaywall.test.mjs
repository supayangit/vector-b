// HLS token and stream guard integration tests backed by PostgreSQL fixtures.
process.env.HLS_SECRET = 'hls_VECTOR_local_test_secret'
process.env.STRIPE_SECRET_KEY = 'sk_test_VECTOR_local_dummy'
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_VECTOR_local_test_secret'

import assert from 'node:assert/strict'
import request from 'supertest'
const jwt = (await import('jsonwebtoken')).default
const { createPgFixtures } = await import('./helpers/pgFixtures.mjs')
const { createVideo } = await import('../repositories/videoRepository.js')
const { clearHlsAccessCache } = await import('../middlewares/hlsAccessGuard.js')
const { closePool } = await import('../config/pg.js')
const { generateId } = await import('../utils/id.js')
const app = (await import('../app.js')).default
const stdoutWrite = process.stdout.write.bind(process.stdout)
process.stdout.write = (chunk, ...args) => stdoutWrite(String(chunk).replace(/([?&]token=)[^\s&]+/g, '$1[redacted]'), ...args)

const fixtures = createPgFixtures('hls-paywall')
const videoId = generateId()
const freeVideoId = generateId()
const otherVideoId = generateId()
const sub = generateId()
let assertions = 0
const check = (condition, message) => { assertions++; assert.ok(condition, message) }
const signed = (claims, expiresIn = '6h') => jwt.sign(claims, process.env.HLS_SECRET, { expiresIn, issuer: 'VECTOR' })

try {
  const user = await fixtures.user()
  fixtures.ids.videos.add(videoId)
  fixtures.ids.videos.add(freeVideoId)
  await createVideo({ id: videoId, slug: `${fixtures.prefix}-premium`, title: `${fixtures.prefix} HLS Premium Test`, isPremium: true, uploaderId: user._id, status: 'published' })
  await createVideo({ id: freeVideoId, slug: `${fixtures.prefix}-free`, title: `${fixtures.prefix} HLS Free Test`, isPremium: false, uploaderId: user._id, status: 'published' })

  let res = await request(app).get(`/api/videos/${videoId}/token`)
  check(res.status === 401 && res.body.success === false, 'token without session â†’ 401')

  clearHlsAccessCache()
  res = await request(app).get(`/uploads/hls/${videoId}/master.m3u8`)
  check(res.status === 403, 'premium playlist without token â†’ 403')
  res = await request(app).get(`/uploads/hls/${videoId}/master.m3u8?token=tampered`)
  check(res.status === 403, 'tampered token â†’ 403')
  res = await request(app).get(`/uploads/hls/${videoId}/master.m3u8?token=${signed({ sub, videoId })}`)
  check(res.status === 404, 'valid premium token passes guard to missing static file')
  res = await request(app).get(`/uploads/hls/${videoId}/master.m3u8?token=${signed({ sub, videoId: otherVideoId })}`)
  check(res.status === 403, 'token for another video â†’ 403')
  res = await request(app).get(`/uploads/hls/${videoId}/master.m3u8?token=${signed({ sub, videoId }, -10)}`)
  check(res.status === 403, 'expired token â†’ 403')

  clearHlsAccessCache()
  res = await request(app).get(`/uploads/hls/${freeVideoId}/master.m3u8`)
  check(res.status === 404, 'free playlist without token passes the guard')
  res = await request(app).get('/uploads/posters/whatever/poster.jpg')
  check(res.status === 404, 'poster path is not gated')
  res = await request(app).get(`/uploads/hls/${freeVideoId}/master.m3u8?token=${signed({ sub, videoId: freeVideoId })}`)
  check(res.status === 404, 'free playlist ignores token and passes the guard')
  console.log(`PostgreSQL HLS paywall verification passed (${assertions} assertions; fixtures cleaned).`)
} catch (error) {
  console.error('HLS paywall verification failed:', error)
  process.exitCode = 1
} finally {
  await fixtures.cleanup()
  await closePool()
  process.stdout.write = stdoutWrite
}

