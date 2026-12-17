import assert from 'node:assert/strict'
import pg from 'pg'
import { createPgFixtures } from './helpers/pgFixtures.mjs'
import { createConnectivityHelpers, classifySuiteFailure } from './helpers/runnerFailureClassification.mjs'
import { getPool, query, closePool } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { hashPassword } from 'better-auth/crypto'
import { createTestUser, updateUserAccess } from '../repositories/userRepository.js'
import Redis from 'ioredis'
import { FRONTEND_URL } from '../config/env.js'

const fixtures = createPgFixtures('category-create-diagnostic')
const events = []
const note = (message) => { events.push(message); console.log(message) }
const connectivity = createConnectivityHelpers({ query: () => getPool().query('SELECT 1') })
let poolClientSequence = 0
let instrumentationStage = 'setup'
let redisDelCalls = 0
const clientIds = new WeakMap()
const originalPoolConnect = pg.Pool.prototype.connect
const originalClientQuery = pg.Client.prototype.query
pg.Pool.prototype.connect = function (...args) {
  const markClient = (client) => {
    if (!clientIds.has(client)) clientIds.set(client, ++poolClientSequence)
    if (instrumentationStage === 'category-request') note(`pg pool connect client=${clientIds.get(client)} total=${this.totalCount} idle=${this.idleCount} waiting=${this.waitingCount}`)
  }
  if (typeof args[0] === 'function') {
    const callback = args[0]
    return originalPoolConnect.call(this, (error, client, release) => {
      if (client) markClient(client)
      callback(error, client, release)
    })
  }
  return originalPoolConnect.apply(this, args).then((client) => { markClient(client); return client })
}
pg.Client.prototype.query = function (...args) {
  const text = typeof args[0] === 'string' ? args[0] : args[0]?.text || ''
  const verb = text.trim().split(/\s+/, 1)[0]?.toUpperCase() || 'UNKNOWN'
  if (instrumentationStage === 'category-request') note(`pg client query client=${clientIds.get(this) || 'pool-or-unknown'} verb=${verb}`)
  return originalClientQuery.apply(this, args)
}
const originalRedisDel = Redis.prototype.del
Redis.prototype.del = function (...args) {
  redisDelCalls += 1
  note(`redis del invoked status=${this.status} offlineQueue=${this.offlineQueue?.length ?? 'unknown'} commandQueue=${this.commandQueue?.length ?? 'unknown'}`)
  return originalRedisDel.apply(this, args)
}
const originalPoolQuery = pg.Pool.prototype.query
pg.Pool.prototype.query = function (...args) {
  if (instrumentationStage === 'category-request') {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text || ''
    const verb = text.trim().split(/\s+/, 1)[0]?.toUpperCase() || 'UNKNOWN'
    note(`pg pool query verb=${verb} total=${this.totalCount} idle=${this.idleCount} waiting=${this.waitingCount}`)
  }
  return originalPoolQuery.apply(this, args)
}

const password = 'category-diagnostic-password'
let fixturesStarted = false
const insertCredential = async (user) => query(
  'INSERT INTO "account" (id,"userId","providerId","accountId",password,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,now(),now())',
  [generateId(), user._id, 'credential', user._id, await hashPassword(password)],
)
const request = async (url, options = {}) => {
  try {
    return await fetch(url, {
      ...options,
      headers: { origin: FRONTEND_URL, ...(options.headers || {}) },
      signal: AbortSignal.timeout(15000),
    })
  } catch (error) {
    const code = error?.code || error?.cause?.code || ''
    const failure = classifySuiteFailure({ status: 1, output: error?.message || '', errorCode: code })
    if (failure.kind === 'infrastructure') {
      note(`request infrastructure failure code=${failure.code} syscall=${failure.syscall} errno=${failure.errno}; waiting for connectivity`)
      const restored = await connectivity.waitForConnectivity({ timeoutMs: 300000, intervalMs: 5000 })
      note(`request connectivity restored=${restored}`)
    }
    throw error
  }
}
const login = async (base, user) => {
  const { rows } = await query('SELECT u."emailVerified" AS verified, u.role, count(a.id)::int AS credential_accounts FROM "user" u LEFT JOIN "account" a ON a."userId"=u.id AND a."providerId"=$2 WHERE u.id=$1 GROUP BY u.id', [user._id, 'credential'])
  note(`auth fixture verified=${Boolean(rows[0]?.verified)} role=${rows[0]?.role} credentialAccounts=${rows[0]?.credential_accounts}`)
  const response = await request(`${base}/api/auth/sign-in/email`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: user.email, password }),
  })
  if (response.status !== 200) {
    let errorCode = 'unavailable'
    try { errorCode = (await response.json())?.code || 'unavailable' } catch {}
    note(`Better Auth sign-in returned status=${response.status} code=${String(errorCode).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48)}`)
  }
  assert.equal(response.status, 200, 'Better Auth sign-in should succeed')
  const cookie = (response.headers.getSetCookie?.() || []).map((value) => value.split(';')[0]).join('; ')
  assert.ok(cookie, 'Better Auth sign-in must issue a session cookie')
  return cookie
}

let appServer
let cacheModule
try {
  const warm = await connectivity.warmUp()
  if (!warm.ok) {
    const failure = classifySuiteFailure({ status: 1, output: warm.error?.message || '', errorCode: warm.error?.code || '' })
    if (failure.kind === 'infrastructure') {
      note(`database warm-up infrastructure failure code=${failure.code} syscall=${failure.syscall} errno=${failure.errno}`)
      process.exitCode = 2
    } else throw warm.error
  } else {
    const { default: app } = await import('../app.js')
    cacheModule = await import('../services/recommendation/recommendationCache.js')
    fixturesStarted = true
    const regular = fixtures.adoptUser(await createTestUser({ email: `${fixtures.prefix}-${generateId()}@VECTOR.test`, name: `${fixtures.prefix} diagnostic regular user`, role: 'user', emailVerified: true }))
    const admin = fixtures.adoptUser(await createTestUser({ email: `${fixtures.prefix}-${generateId()}@VECTOR.test`, name: `${fixtures.prefix} diagnostic admin user`, role: 'admin', emailVerified: true }))
    await updateUserAccess(regular._id, { emailVerified: true })
    await updateUserAccess(admin._id, { emailVerified: true })
    await insertCredential(regular)
    await insertCredential(admin)

    appServer = app.listen(0, '127.0.0.1')
    await new Promise((resolve, reject) => { appServer.once('listening', resolve); appServer.once('error', reject) })
    const address = appServer.address()
    const base = `http://127.0.0.1:${address.port}`
    const regularCookie = await login(base, regular)
    const adminCookie = await login(base, admin)

    let response = await request(`${base}/api/admin/categories`, { headers: { cookie: regularCookie } })
    note(`request role=regular method=GET route=/api/admin/categories status=${response.status}`)
    assert.equal(response.status, 403)

    const name = `${fixtures.prefix} diagnostic category`
    const started = Date.now()
    let outcome = 'responded'
    instrumentationStage = 'category-request'
    try {
      response = await request(`${base}/api/admin/categories`, {
        method: 'POST', headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      })
      note(`request role=admin method=POST route=/api/admin/categories status=${response.status} durationMs=${Date.now() - started}`)
    } catch (error) {
      outcome = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'request-error'
      note(`request role=admin method=POST route=/api/admin/categories outcome=${outcome} durationMs=${Date.now() - started}`)
    }
    assert.equal(outcome, 'responded', 'admin category creation must respond before the hard timeout')
    assert.equal(response.status, 201, 'admin category creation returns 201')
    const body = await response.json()
    assert.equal(body?.success, true, 'admin category creation preserves the success envelope')
    assert.ok(body?.data?.id, 'admin category response includes its API id')
    fixtures.track('categories', { id: body.data.id })
    note(`response shape success=${Boolean(body?.success)} hasCategoryId=${Boolean(body?.data?.id)} hasLegacyId=${Boolean(body?.data?._id)}`)
    const activity = await query('SELECT count(*)::int AS count FROM admin_activities WHERE actor_user_id=$1 AND entity_id=$2 AND action=$3', [admin._id, body.data.id, 'category_created'])
    assert.equal(activity.rows[0].count, 1, 'admin category creation records its activity using the API id field')
    note('regression assertion admin activity recorded=true')

    const createdCategories = await query('SELECT id FROM categories WHERE slug LIKE $1', [`${fixtures.prefix}%`])
    for (const row of createdCategories.rows) fixtures.track('categories', { id: row.id })

    const pool = getPool()
    instrumentationStage = 'diagnostics'
    note(`diagnostics postgresOnlyRuntime=true redisDelCalls=${redisDelCalls} poolTotal=${pool.totalCount} poolIdle=${pool.idleCount} poolWaiting=${pool.waitingCount}`)
    if (cacheModule && redisDelCalls > 0) {
      const redis = cacheModule.getRecommendationCacheClient()
      note(`diagnostics recommendationRedisStatus=${redis.status} offlineQueue=${redis.offlineQueue?.length ?? 'unknown'} commandQueue=${redis.commandQueue?.length ?? 'unknown'}`)
    }
    note(`diagnostic result=${outcome}`)
  }
} finally {
  try { if (fixturesStarted) await fixtures.cleanup() } finally {
    if (appServer) {
      appServer.closeAllConnections?.()
      await new Promise((resolve) => appServer.close(resolve))
    }
    if (cacheModule) await cacheModule.closeRecommendationCache()
    pg.Pool.prototype.connect = originalPoolConnect
    pg.Client.prototype.query = originalClientQuery
    pg.Pool.prototype.query = originalPoolQuery
    Redis.prototype.del = originalRedisDel
    await closePool()
  }
}

