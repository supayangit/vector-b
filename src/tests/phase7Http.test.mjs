import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import request from 'supertest'
import { fromNodeHeaders } from 'better-auth/node'
import app from '../app.js'
import { closePool } from '../config/pg.js'
import { getAuth } from '../config/betterAuth.js'
import { FRONTEND_URL } from '../config/env.js'
import { setEmailTransportForTests } from '../config/mailer.js'
import { findUsersByEmails, updateUserAccess } from '../repositories/userRepository.js'
import { createPgFixtures } from './helpers/pgFixtures.mjs'

const fixtures = createPgFixtures('phase7-http')
const require = createRequire(import.meta.url)
const assertMongooseUnavailable = () => {
  assert.throws(() => require.resolve('mongoose'), { code: 'MODULE_NOT_FOUND' }, 'Mongoose is not installed')
}
const password = 'Phase7Http#2026'
const origin = FRONTEND_URL

const createSession = async (role) => {
  const email = `${fixtures.prefix}-${role}@example.invalid`
  await getAuth().api.signUpEmail({ body: { name: `${fixtures.prefix} ${role}`, email, password } })
  const user = (await findUsersByEmails([email]))[0]
  assert(user?.id, `${role} marker user exists`)
  fixtures.adoptUser(user)
  await updateUserAccess(user.id, { emailVerified: true, role })
  const result = await getAuth().api.signInEmail({ body: { email, password }, returnHeaders: true })
  const setCookie = result?.headers?.get('set-cookie')
  assert(setCookie, `${role} marker user signs in`)
  const cookie = setCookie.split('\n')[0].split(',').find((value) => value.includes('='))?.split(';')[0]
  const session = await getAuth().api.getSession({ headers: fromNodeHeaders({ cookie }) })
  assert.equal(String(session?.user?.id || ''), String(user.id))
  return { id: user.id, cookie }
}

const get = async (route, cookie = '') => request(app)
  .get(route)
  .set('Origin', origin)
  .set('Cookie', cookie)
  .timeout({ response: 12000, deadline: 15000 })

try {
  assert(origin, 'trusted frontend Origin is configured')
  setEmailTransportForTests(async () => ({ captured: true }))
  const user = await createSession('user')
  const admin = await createSession('admin')
  const video = await fixtures.video(user.id, { title: 'phase7 HTTP search marker', status: 'published' })

  assertMongooseUnavailable()
  for (const term of [fixtures.prefix, fixtures.prefix.toUpperCase(), 'phase7 HTTP search marker', '%', '_', '\\', 'x'.repeat(300)]) {
    const search = await get(`/api/videos?search=${encodeURIComponent(term)}`)
    assert.equal(search.status, 200, `video search returns HTTP 200 for ${JSON.stringify(term)}`)
    assert.equal(search.headers['access-control-allow-origin'], origin, 'video search allows trusted Origin')
    assert.deepEqual(Object.keys(search.body).sort(), ['data', 'message', 'pagination', 'success'].sort())
    assert.equal(search.body.success, true)
    assert(Array.isArray(search.body.data), 'search data remains an array')
    assert.deepEqual(Object.keys(search.body.pagination).sort(), ['page', 'limit', 'totalItems', 'totalPages', 'hasNextPage', 'hasPrevPage'].sort())
    if ([fixtures.prefix, fixtures.prefix.toUpperCase(), 'phase7 HTTP search marker'].includes(term)) {
      assert(search.body.data.some((item) => item.id === video._id || item._id === video._id), 'search returns the marker video')
    }
    assertMongooseUnavailable()
  }

  const dashboard = await get('/api/admin/dashboard', admin.cookie)
  assert.equal(dashboard.status, 200, 'admin dashboard returns HTTP 200')
  assert.equal(dashboard.headers['access-control-allow-origin'], origin, 'dashboard allows trusted Origin')
  assert.deepEqual(Object.keys(dashboard.body).sort(), ['data', 'success'].sort())
  assert.equal(dashboard.body.success, true)
  assert(dashboard.body.data.overview.publishedVideos >= 1, 'dashboard includes the marker published video')
  assertMongooseUnavailable()

  const users = await get(`/api/admin/users?search=${encodeURIComponent(fixtures.prefix)}`, admin.cookie)
  assert.equal(users.status, 200, 'admin user listing returns HTTP 200')
  assert.equal(users.headers['access-control-allow-origin'], origin, 'user listing allows trusted Origin')
  assert.deepEqual(Object.keys(users.body).sort(), ['data', 'pagination', 'success'].sort())
  assert.equal(users.body.success, true)
  assert(users.body.data.some((item) => item.id === admin.id), 'user listing returns the marker admin')

  assertMongooseUnavailable()
  console.log('Phase 7 HTTP probes passed; Mongoose is unavailable to the runtime')
} finally {
  await fixtures.cleanup()
  await closePool()
}
