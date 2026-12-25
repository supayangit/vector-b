import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'

// This suite intentionally ignores DATABASE_URL from .env. It will not import
// the app (which loads the database config) until both dedicated test URLs and
// their independently supplied target identities pass this guard.
const dbEnv = 'VECTORNOW_NEWS_REPORT_TEST_DATABASE_URL'
const unpooledEnv = 'VECTORNOW_NEWS_REPORT_TEST_DATABASE_URL_UNPOOLED'
const hostEnv = 'VECTORNOW_NEWS_REPORT_TEST_DATABASE_HOST'
const unpooledHostEnv = 'VECTORNOW_NEWS_REPORT_TEST_DATABASE_HOST_UNPOOLED'
const nameEnv = 'VECTORNOW_NEWS_REPORT_TEST_DATABASE_NAME'
const required = [dbEnv, unpooledEnv, hostEnv, unpooledHostEnv, nameEnv]
const missing = required.filter((name) => !process.env[name]?.trim())
if (missing.length) {
  throw new Error(`Refusing to load HTTP integration suite: dedicated isolated database settings are missing (${missing.join(', ')}).`)
}

const targetName = process.env[nameEnv].trim()
const inspectUrl = (name, expectedHost) => {
  let parsed
  try { parsed = new URL(process.env[name]) } catch { throw new Error(`Refusing to load HTTP integration suite: ${name} is not a valid PostgreSQL URL.`) }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error(`Refusing to load HTTP integration suite: ${name} must use PostgreSQL.`)
  if (parsed.hostname.toLowerCase() !== expectedHost.trim().toLowerCase()) {
    throw new Error(`Refusing to load HTTP integration suite: ${name} does not match its separately configured isolated host.`)
  }
  if (parsed.pathname.slice(1) !== targetName) throw new Error(`Refusing to load HTTP integration suite: ${name} does not match the separately configured isolated database name.`)
  if (parsed.hostname.toLowerCase().includes('ep-wild-math-besyk2ve')) {
    throw new Error(`Refusing to load HTTP integration suite: the configured endpoint is the known production Neon host.`)
  }
  return parsed.hostname.toLowerCase()
}

const pooledHost = inspectUrl(dbEnv, process.env[hostEnv])
const directHost = inspectUrl(unpooledEnv, process.env[unpooledHostEnv])
if (pooledHost === directHost) throw new Error('Refusing to load HTTP integration suite: pooled and direct isolated hosts must be explicitly distinct.')
process.env.DATABASE_URL = process.env[dbEnv]
process.env.DATABASE_URL_UNPOOLED = process.env[unpooledEnv]
process.env.NODE_ENV = 'development'
process.env.BETTER_AUTH_URL = 'http://localhost:5000'
process.env.CLIENT_URL = 'http://localhost:3000'
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('base64url')
// Explicitly remove any accidental external service configuration before the
// app imports. These routes do not need Redis, object storage, or email.
for (const name of ['REDIS_URL', 'S3_ENDPOINT', 'S3_BUCKET_NAME', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'CDN_BASE_URL', 'BREVO_API_KEY', 'BREVO_SENDER_EMAIL', 'BREVO_SENDER_NAME']) delete process.env[name]

const [{ default: app }, { closePool, getPool }, { fromNodeHeaders }, { getAuth }, { findUsersByEmails, updateUserAccess }, { setEmailTransportForTests }, { createPgFixtures }, { default: request }] = await Promise.all([
  import('../app.js'),
  import('../config/pg.js'),
  import('better-auth/node'),
  import('../config/betterAuth.js'),
  import('../repositories/userRepository.js'),
  import('../config/mailer.js'),
  import('./helpers/pgFixtures.mjs'),
  import('supertest'),
])

const fixtures = createPgFixtures('news-reports-http')
const api = request(app)
const quoteIds = []
const videoReportIds = []
const marker = fixtures.prefix
const password = 'NewsReportHttpTest#2026'
const cookies = new Map()
const userIds = new Map()
let requestAddress = 1
const sourceAddress = () => `198.51.100.${(requestAddress++ % 250) + 1}`
const routed = (verb, path, cookie) => {
  const call = api[verb](path).set('X-Forwarded-For', sourceAddress())
  if (cookie) call.set('Cookie', cookie)
  return call
}

setEmailTransportForTests(async () => ({ captured: true }))

const signup = async (label, role) => {
  const email = `${marker}-${label}@example.invalid`
  await getAuth().api.signUpEmail({ body: { name: `${marker} ${label}`, email, password } })
  const user = (await findUsersByEmails([email]))[0]
  assert(user, `Better Auth created ${label}`)
  fixtures.adoptUser({ id: String(user.id) })
  await updateUserAccess(user.id, { emailVerified: true, role })
  const result = await getAuth().api.signInEmail({ body: { email, password }, returnHeaders: true })
  const setCookie = result?.headers?.get('set-cookie')
  assert(setCookie, `Better Auth created ${label} session`)
  const cookie = setCookie.split('\n')[0].split(',').find((part) => part.includes('='))?.split(';')[0]
  assert(cookie, `${label} session cookie parsed`)
  const session = await getAuth().api.getSession({ headers: fromNodeHeaders({ cookie }) })
  assert(session?.user, `${label} session cookie resolves`)
  fixtures.adoptUser({ id: String(session.user.id) })
  cookies.set(label, cookie)
  userIds.set(label, String(session.user.id))
  return String(session.user.id)
}

const createQuote = async (label) => {
  const id = randomUUID()
  quoteIds.push(id)
  await getPool().query(
    `INSERT INTO quotes(id,slug,headline,status,source_url,verification,checked_by,published_at)
     VALUES($1::uuid,$2,$3,'published','https://example.invalid/source','verified',$4,now())`,
    [id, `${marker}-${label}-${randomUUID()}`, `${marker} ${label}`, `${marker} editor`]
  )
  return id
}

const reportState = async (quoteId, cookie) => {
  const result = await routed('get', `/api/quotes/${quoteId}/reports/me`, cookie)
  assert.equal(result.status, 200, result.body.message)
  return result.body.data.hasReported
}

const adminList = (contentType, query = {}) => routed('get', '/api/admin/action', cookies.get('admin'))
  .query({ type: 'report', contentType, filter: 'all', ...query })

const getReportRows = async (contentType) => {
  const response = await adminList(contentType, { limit: 100 })
  assert.equal(response.status, 200, response.body.message)
  return response.body
}

test('authenticated news and legacy video reports work through Express and isolated PostgreSQL', async (t) => {
  try {
    const database = await getPool().query('SELECT current_database() AS name, inet_server_addr()::text AS address')
    assert.equal(database.rows[0].name, targetName, 'connected database matches the explicit isolated database name')
    assert(database.rows[0].address, 'PostgreSQL returned a server address')
    const migration = await getPool().query("SELECT to_regclass('public.news_reports') AS table_name")
    assert.equal(migration.rows[0].table_name, 'news_reports', 'migration 0016 is already applied; tests never apply migrations')

    const reporterId = await signup('reporter', 'user')
    const secondUserId = await signup('second-user', 'user')
    const adminId = await signup('admin', 'admin')
    const quoteOne = await createQuote('article-one')
    const quoteTwo = await createQuote('article-two')
    const quoteThree = await createQuote('article-three')
    const quoteFour = await createQuote('article-four')
    const quoteFive = await createQuote('article-five')
    const quoteSnapshot = await getPool().query(
      'SELECT id,status,verification,checked_by,published_at,updated_at FROM quotes WHERE id=ANY($1::uuid[]) ORDER BY id',
      [quoteIds]
    )
    const baseline = await getPool().query(
      'SELECT (SELECT count(*)::int FROM news_reports) AS news,(SELECT count(*)::int FROM reports) AS video'
    )
    const baselineNews = baseline.rows[0].news
    const baselineVideo = baseline.rows[0].video
    assert.equal(baselineNews + baselineVideo, 0, 'isolated integration database contains no pre-existing report data')
    const baselineAll = baselineNews + baselineVideo

    await t.test('anonymous and malformed submissions are rejected', async () => {
      const anonymous = await routed('post', `/api/quotes/${quoteOne}/reports`).send({ reason: 'misinformation' })
      assert.equal(anonymous.status, 401)
      for (const [path, body] of [
        ['/api/quotes/not-a-uuid/reports', { reason: 'misinformation' }],
        [`/api/quotes/${quoteOne}/reports`, { reason: 'not-approved' }],
        [`/api/quotes/${quoteOne}/reports`, { reason: 'misinformation', extra: 'rejected' }],
        [`/api/quotes/${quoteOne}/reports`, {}],
      ]) {
        const response = await routed('post', path, cookies.get('reporter')).send(body)
        assert.equal(response.status, 400, response.body.message)
      }
      const missingQuote = await routed('post', `/api/quotes/${randomUUID()}/reports`, cookies.get('reporter')).send({ reason: 'misinformation' })
      assert.equal(missingQuote.status, 404)
    })

    let firstNewsReportId
    await t.test('submission derives reporter from session, rejects duplicate, and scopes state per user', async () => {
      const created = await routed('post', `/api/quotes/${quoteOne}/reports`, cookies.get('reporter')).send({ reason: 'misinformation' })
      assert.equal(created.status, 201, created.body.message)
      firstNewsReportId = created.body.data._id || created.body.data.id
      assert(firstNewsReportId)
      assert.equal(created.body.data.reason, 'misinformation')
      assert.equal(created.body.data.status, 'pending')
      assert.equal(await reportState(quoteOne, cookies.get('reporter')), true)
      assert.equal(await reportState(quoteOne, cookies.get('second-user')), false)

      const duplicate = await routed('post', `/api/quotes/${quoteOne}/reports`, cookies.get('reporter')).send({ reason: 'misinformation' })
      assert.equal(duplicate.status, 409)
      const independent = await routed('post', `/api/quotes/${quoteOne}/reports`, cookies.get('second-user')).send({ reason: 'misattribution' })
      assert.equal(independent.status, 201, independent.body.message)
      assert.equal(await reportState(quoteOne, cookies.get('second-user')), true)
      assert.equal(await reportState(quoteOne, cookies.get('reporter')), true)

      const rows = await getReportRows('news')
      const reporterRow = rows.data.find((item) => item._id === firstNewsReportId)
      assert.equal(reporterRow?.userId?.id, reporterId, 'reporter identity comes from authenticated session')
      assert.notEqual(reporterRow?.userId?.id, secondUserId)
    })

    let parallelReportId
    await t.test('parallel duplicate submissions create exactly one report', async () => {
      const attempts = await Promise.all(Array.from({ length: 6 }, () =>
        routed('post', `/api/quotes/${quoteTwo}/reports`, cookies.get('reporter')).send({ reason: 'misattribution' })
      ))
      assert.equal(attempts.filter((response) => response.status === 201).length, 1)
      assert.equal(attempts.filter((response) => response.status === 409).length, 5)
      parallelReportId = attempts.find((response) => response.status === 201).body.data._id
      assert(parallelReportId)
    })

    await t.test('admin authorization, global type filters, ordering, totals, and pagination', async () => {
      const userDenied = await routed('get', '/api/admin/action', cookies.get('reporter')).query({ type: 'report', contentType: 'all' })
      assert.equal(userDenied.status, 403)
      const anonymousDenied = await routed('get', '/api/admin/action').query({ type: 'report', contentType: 'all' })
      assert.equal(anonymousDenied.status, 401)

      for (const [quoteId, label, reason] of [[quoteThree, 'reporter', 'fabricated_content'], [quoteFour, 'second-user', 'misinformation'], [quoteFive, 'reporter', 'misattribution']]) {
        const response = await routed('post', `/api/quotes/${quoteId}/reports`, cookies.get(label)).send({ reason })
        assert.equal(response.status, 201, response.body.message)
      }
      const video = await fixtures.video(reporterId, { title: 'legacy report compatibility', status: 'published' })
      const videoResponse = await routed('post', '/api/action?type=report', cookies.get('second-user'))
        .send({ videoId: video._id, reason: 'Harmful or dangerous content', description: `${marker} legacy video report` })
      assert.equal(videoResponse.status, 201, videoResponse.body.message)
      videoReportIds.push(videoResponse.body.data._id || videoResponse.body.data.id)

      const news = await getReportRows('news')
      const videos = await getReportRows('video')
      const all = await getReportRows('all')
      assert.equal(news.pagination.total, baselineNews + 6)
      assert.equal(videos.pagination.total, baselineVideo + 1)
      assert.equal(all.pagination.total, baselineAll + 7)
      assert(news.data.every((row) => row.contentType === 'news'))
      assert(videos.data.every((row) => row.contentType === 'video'))
      assert.equal(all.data.filter((row) => row.contentType === 'news').length, 6)
      assert.equal(all.data.filter((row) => row.contentType === 'video').length, 1)
      assert(all.data.some((row) => row._id === parallelReportId))

      const pages = []
      for (let page = 1; page <= 4; page += 1) {
        const result = await adminList('all', { page, limit: 2 })
        assert.equal(result.status, 200)
        assert.equal(result.body.pagination.total, baselineAll + 7)
        pages.push(...result.body.data.map((row) => row._id))
      }
      assert.equal(new Set(pages).size, pages.length, 'global pagination contains no repeated reports')
      for (const id of [firstNewsReportId, parallelReportId, ...videoReportIds]) assert(pages.includes(id))
      const sorted = [...pages].sort((left, right) => {
        const a = all.data.findIndex((row) => row._id === left)
        const b = all.data.findIndex((row) => row._id === right)
        return a - b
      })
      assert.deepEqual(pages, sorted, 'paginated pages preserve the global list order')
      assert.equal(adminId, userIds.get('admin'))

      const legacyReview = await routed('patch', `/api/admin/action/${videoReportIds[0]}?type=report`, cookies.get('admin'))
        .send({ status: 'reviewed', adminNote: `${marker} legacy video review` })
      assert.equal(legacyReview.status, 200, legacyReview.body.message)
      assert.equal(legacyReview.body.data.reviewedBy?.id, adminId, 'legacy video moderation keeps its default content type and session reviewer')
      const legacyDelete = await routed('delete', `/api/admin/action/${videoReportIds[0]}?type=report`, cookies.get('admin'))
      assert.equal(legacyDelete.status, 200)
    })

    await t.test('news moderation stores reviewer identity; only reviewed or dismissed reports can be deleted', async () => {
      const review = await routed('patch', `/api/admin/action/${firstNewsReportId}?type=report&contentType=news`, cookies.get('admin'))
        .send({ status: 'reviewed', adminNote: `${marker} reviewed` })
      assert.equal(review.status, 200, review.body.message)
      assert.equal(review.body.data.status, 'reviewed')
      assert.equal(review.body.data.reviewedBy?.id, adminId)

      const pendingDelete = await routed('delete', `/api/admin/action/${parallelReportId}?type=report&contentType=news`, cookies.get('admin'))
      assert.equal(pendingDelete.status, 409)
      const dismissed = await routed('patch', `/api/admin/action/${parallelReportId}?type=report&contentType=news`, cookies.get('admin'))
        .send({ status: 'dismissed', adminNote: `${marker} dismissed` })
      assert.equal(dismissed.status, 200)
      assert.equal(dismissed.body.data.status, 'dismissed')
      assert.equal(dismissed.body.data.reviewedBy?.id, adminId)
      const reviewedDelete = await routed('delete', `/api/admin/action/${firstNewsReportId}?type=report&contentType=news`, cookies.get('admin'))
      const dismissedDelete = await routed('delete', `/api/admin/action/${parallelReportId}?type=report&contentType=news`, cookies.get('admin'))
      assert.equal(reviewedDelete.status, 200)
      assert.equal(dismissedDelete.status, 200)
    })

    await t.test('reporting and moderation leave quote verification and publication fields unchanged', async () => {
      const after = await getPool().query(
        'SELECT id,status,verification,checked_by,published_at,updated_at FROM quotes WHERE id=ANY($1::uuid[]) ORDER BY id',
        [quoteIds]
      )
      assert.deepEqual(after.rows, quoteSnapshot.rows)
      assert(after.rows.every((row) => row.status === 'published' && row.verification === 'verified'))
    })
  } finally {
    try {
      const pool = getPool()
      if (quoteIds.length) await pool.query('DELETE FROM news_reports WHERE quote_id=ANY($1::uuid[])', [quoteIds])
      if (quoteIds.length) await pool.query('DELETE FROM quotes WHERE id=ANY($1::uuid[])', [quoteIds])
      await fixtures.cleanup()
    } finally {
      await closePool()
    }
  }
})
