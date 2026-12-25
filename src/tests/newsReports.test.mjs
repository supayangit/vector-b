import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import request from 'supertest'
import { NEWS_REPORT_REASONS, NEWS_REPORT_REASON_SET } from '../config/newsReportReasons.js'
import { createNewsReport, hasNewsReport, listAdminAllReports } from '../repositories/newsReportRepository.js'
import { getMyNewsReportState, submitNewsReport } from '../services/newsReportService.js'
import { createNewsReport as createNewsReportController, getMyNewsReport as getMyNewsReportController } from '../controllers/quoteController.js'
import { deleteNewsReport, updateNewsReportReview } from '../repositories/newsReportRepository.js'
import { newsReportLimiter } from '../middlewares/rateLimiter.js'

const userId = '0123456789abcdef01234567'
const quoteId = '123e4567-e89b-42d3-a456-426614174000'
const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this }, json(body) { this.body = body; return this } })

test('news report reasons expose only the approved stable codes and labels', () => {
  assert.deepEqual(NEWS_REPORT_REASONS, [
    { code: 'misinformation', label: 'False or misleading information' },
    { code: 'misattribution', label: 'Misattributed quote' },
    { code: 'unreliable_source', label: 'Missing or unreliable source' },
    { code: 'fabricated_content', label: 'Manipulated or fabricated content' },
    { code: 'inappropriate_content', label: 'Harmful or inappropriate content' },
    { code: 'other_violation', label: 'Other policy violation' },
  ])
  assert.equal(NEWS_REPORT_REASON_SET.size, 6)
})

test('submission rejects unauthenticated identity, invalid UUID, unsupported reason, and extra service data before persistence', async () => {
  await assert.rejects(submitNewsReport({ userId: '', quoteId, reason: 'misinformation' }), (error) => error.statusCode === 401)
  await assert.rejects(submitNewsReport({ userId, quoteId: 'article-slug', reason: 'misinformation' }), (error) => error.statusCode === 400)
  await assert.rejects(submitNewsReport({ userId, quoteId, reason: 'free text' }), (error) => error.statusCode === 400)
  assert.equal(await getMyNewsReportState({ userId: null, quoteId }), false)
  await assert.rejects(getMyNewsReportState({ userId, quoteId: 'bad-id' }), (error) => error.statusCode === 400)
})

test('submission controller rejects client-supplied identity and anonymous state exposes only false', async () => {
  const rejected = response()
  await createNewsReportController({ body: { reason: 'misinformation', userId }, params: { id: quoteId }, user: { id: userId } }, rejected)
  assert.equal(rejected.statusCode, 400)
  assert.deepEqual(rejected.body, { success: false, message: 'Request body must contain only reason' })

  const anonymous = response()
  await getMyNewsReportController({ params: { id: quoteId }, user: undefined }, anonymous)
  assert.equal(anonymous.statusCode, 200)
  assert.deepEqual(anonymous.body, { success: true, data: { hasReported: false } })
})

test('repository persists the session user and quote UUID and translates unique violations', async () => {
  const statements = []
  const executor = { query: async (sql, values = []) => {
    statements.push({ sql, values })
    if (sql.startsWith('SELECT 1 FROM quotes')) return { rowCount: 1, rows: [{ '?column?': 1 }] }
    if (sql.startsWith('INSERT INTO news_reports')) return { rowCount: 1, rows: [{ id: 'abcdef0123456789abcdef01' }] }
    return { rowCount: 1, rows: [{ _id: 'abcdef0123456789abcdef01', userId, quoteId, reason: 'misinformation', status: 'pending' }] }
  } }
  const created = await createNewsReport({ userId, quoteId, reason: 'misinformation' }, executor)
  assert.equal(created.status, 'pending')
  const insert = statements.find(({ sql }) => sql.startsWith('INSERT INTO news_reports'))
  assert.equal(insert.values[1], userId)
  assert.equal(insert.values[2], quoteId)
  assert.match(insert.sql, /news_reports\(id,user_id,quote_id,reason\)/)

  const duplicateExecutor = { query: async (sql) => {
    if (sql.startsWith('SELECT 1 FROM quotes')) return { rowCount: 1, rows: [{}] }
    throw Object.assign(new Error('duplicate'), { code: '23505' })
  } }
  await assert.rejects(createNewsReport({ userId, quoteId, reason: 'misinformation' }, duplicateExecutor), (error) => error.code === 11000)
})

test('report state query is scoped to the supplied authenticated user and quote', async () => {
  let params
  const executor = { query: async (_sql, values) => { params = values; return { rows: [{ hasReported: true }] } } }
  assert.equal(await hasNewsReport(userId, quoteId, executor), true)
  assert.deepEqual(params, [userId, quoteId])
})

test('all-content admin listing uses one UNION query with global count and pagination', async () => {
  const calls = []
  const executor = { query: async (sql, values) => {
    calls.push({ sql, values })
    if (sql.includes('count(*)')) return { rows: [{ count: 27 }] }
    return { rows: [{ id: 'abcdef0123456789abcdef01', contentType: 'news', contentId: quoteId, quoteId: undefined,
      target: { id: quoteId, slug: 'headline-slug', headline: 'Headline' }, userId, status: 'pending', reason: 'misinformation', user: {}, reviewer: null }] }
  } }
  const result = await listAdminAllReports({ page: 2, limit: 10, activeOnly: true }, executor)
  assert.equal(result.total, 27)
  assert.equal(result.reports[0].contentType, 'news')
  assert.equal(result.reports[0].quoteId.slug, 'headline-slug')
  assert.equal(calls.length, 2)
  assert.match(calls[1].sql, /UNION ALL/)
  assert.match(calls[1].sql, /ORDER BY combined\."createdAt" DESC/)
  assert.deepEqual(calls[1].values, [10, 10])
})

test('news report limiter rejects requests after its dedicated ten-request budget', async () => {
  const app = express()
  app.post('/reports', newsReportLimiter, (_req, res) => res.status(201).json({ success: true }))
  const statuses = []
  for (let index = 0; index < 11; index += 1) statuses.push((await request(app).post('/reports')).status)
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(201))
  assert.equal(statuses[10], 429)
})

test('moderation records reviewer/status and refuses deletion while pending', async () => {
  let updateValues
  const updateExecutor = { query: async (sql, values) => {
    if (sql.startsWith('UPDATE news_reports')) { updateValues = values; return { rows: [{ id: 'abcdef0123456789abcdef01' }] } }
    return { rows: [{ _id: 'abcdef0123456789abcdef01', userId, quoteId, reason: 'misinformation', status: 'reviewed', reviewedBy: userId }] }
  } }
  const reviewed = await updateNewsReportReview({ reportId: 'abcdef0123456789abcdef01', status: 'reviewed', reviewedBy: userId, adminNote: ' checked ' }, updateExecutor)
  assert.equal(reviewed.status, 'reviewed')
  assert.equal(updateValues[3], userId)
  assert.equal(updateValues[2], 'checked')

  const pendingExecutor = { query: async () => ({ rows: [{ _id: 'abcdef0123456789abcdef01', status: 'pending' }] }) }
  await assert.rejects(deleteNewsReport('abcdef0123456789abcdef01', pendingExecutor), (error) => error.message === 'PendingReportCannotBeDeleted')
})
