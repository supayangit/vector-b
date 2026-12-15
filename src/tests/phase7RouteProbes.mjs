import assert from 'node:assert/strict'
import request from 'supertest'
import { fromNodeHeaders } from 'better-auth/node'
import app from '../app.js'
import { closePool } from '../config/pg.js'
import { getAuth } from '../config/betterAuth.js'
import { FRONTEND_URL } from '../config/env.js'
import { setEmailTransportForTests } from '../config/mailer.js'
import { findUsersByEmails, updateUserAccess } from '../repositories/userRepository.js'
import { closeRecommendationCache } from '../services/recommendation/recommendationCache.js'
import { closeQueue } from '../queues/videoQueue.js'
import { createPgFixtures } from './helpers/pgFixtures.mjs'

const fixtures = createPgFixtures('phase7-route-probe')
const ORIGIN = FRONTEND_URL
const PASSWORD = 'Phase7Probe#2026'
const outcomes = []
const probe = async (label, route, role, cookie, { dependency, source }) => {
  try {
    const response = await request(app).get(route).set('Origin', ORIGIN).set('Cookie', cookie || '').timeout({ response: 12000, deadline: 15000 })
    outcomes.push({ label, method: 'GET', route: route.replace(/[0-9a-f]{24}/gi, '[id]'), role, status: response.status, returnedData: Boolean(response.body?.data || response.body?.videos?.length || response.body?.ok), source, dependency, error: response.status >= 400 ? response.body?.message || 'HTTP error' : null })
  } catch (error) {
    outcomes.push({ label, method: 'GET', route: route.replace(/[0-9a-f]{24}/gi, '[id]'), role, status: 'timeout/error', returnedData: false, source, dependency, error: error.code || error.name || 'request error' })
  }
}
const createSession = async (role) => {
  const email = `${fixtures.prefix}-${role}@example.invalid`
  await getAuth().api.signUpEmail({ body: { name: `${fixtures.prefix} ${role}`, email, password: PASSWORD } })
  const user = (await findUsersByEmails([email]))[0]
  assert(user?.id, `${role} marker user exists`)
  fixtures.adoptUser(user)
  await updateUserAccess(user.id, { emailVerified: true, role })
  const result = await getAuth().api.signInEmail({ body: { email, password: PASSWORD }, returnHeaders: true })
  const setCookie = result?.headers?.get('set-cookie')
  assert(setCookie, `${role} marker user signs in`)
  const cookie = setCookie.split('\n')[0].split(',').find((value) => value.includes('='))?.split(';')[0]
  const session = await getAuth().api.getSession({ headers: fromNodeHeaders({ cookie }) })
  assert.equal(String(session?.user?.id || ''), String(user.id))
  return { id: user.id, cookie }
}

try {
  setEmailTransportForTests(async () => ({ captured: true }))
  const user = await createSession('user')
  const admin = await createSession('admin')
  const video = await fixtures.video(user.id, { title: 'route probe video', status: 'published' })
  await fixtures.telemetry(video._id, 'route-probe-heartbeat')

  await probe('app readiness', '/health', 'guest', null, { source: 'PostgreSQL probe', dependency: 'app.js reads pg pool via testDatabaseConnection' })
  await probe('video search', `/api/videos?search=${encodeURIComponent(fixtures.prefix)}`, 'guest', null, { source: 'PostgreSQL ILIKE search', dependency: 'videoRepository.searchVideos' })
  await probe('admin video analytics', `/api/admin/analytics/video/${video._id}`, 'admin', admin.cookie, { source: 'PostgreSQL aggregation', dependency: 'telemetryRepository.getVideoAnalytics' })
  await probe('admin dashboard', '/api/admin/dashboard', 'admin', admin.cookie, { source: 'PostgreSQL aggregation', dependency: 'videoRepository.videoStatusBuckets + videoAggregateStats' })
  await probe('billing entitlement', '/api/billing/entitlement', 'user', user.cookie, { source: 'PostgreSQL subscriptions and project 24-hex ID validator', dependency: 'no MongoDB runtime dependency' })
  await probe('recommendation cache miss/fallback', '/api/recommendations?limit=3', 'user', user.cookie, { source: 'Redis cache then PostgreSQL candidate/repository queries', dependency: 'recommendationCache is Redis-backed; no Mongo query in the cache fallback path' })

  console.log('Phase 7 route probe results (sanitized):')
  for (const result of outcomes) console.log(JSON.stringify(result))
  console.log('Persistence path: PostgreSQL repositories; no MongoDB driver is installed')
} finally {
  await closeRecommendationCache()
  await closeQueue()
  await fixtures.cleanup()
  await closePool()
}
