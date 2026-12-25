import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import app from '../app.js'
import { closePool, getPool } from '../config/pg.js'
import { recordQuoteShare } from '../services/quoteShareService.js'

const api = request.agent(app)
const marker = `quote-share-${randomUUID()}`
const quotes = {}

test('quote share service validates event identifiers and platform allowlist', async () => {
  await assert.rejects(recordQuoteShare({ quoteId: 'bad-id', eventId: randomUUID(), platform: 'facebook' }), { statusCode: 400 })
  await assert.rejects(recordQuoteShare({ quoteId: randomUUID(), eventId: 'bad-event', platform: 'facebook' }), { statusCode: 400 })
  await assert.rejects(recordQuoteShare({ quoteId: randomUUID(), eventId: randomUUID(), platform: 'unknown' }), { statusCode: 400 })
})

test('published article share actions persist atomically and count once per viewer and article', async (t) => {
  const pool = getPool()
  try {
    for (const status of ['published', 'draft', 'retracted']) {
      const values = status === 'published'
        ? [`${marker}-${status}`, status, 'https://example.invalid/source', marker]
        : [`${marker}-${status}`, status, null, null]
      const result = await pool.query(`INSERT INTO quotes(slug,status,source_url,checked_by,published_at)
        VALUES($1,$2,$3,$4,CASE WHEN $2='published' THEN now() ELSE NULL END) RETURNING id`, values)
      quotes[status] = String(result.rows[0].id)
    }

    t.after(async () => {
      await pool.query('DELETE FROM quotes WHERE id=ANY($1::uuid[])', [Object.values(quotes)])
      await closePool()
    })

    const publishedId = quotes.published
    const share = (eventId, platform = 'facebook', id = publishedId, client = api) => client.post(`/api/quotes/${id}/share`).send({ eventId, platform })
    const firstEvent = randomUUID()
    const first = await share(firstEvent).expect(200)
    assert.deepEqual(first.body.data, { quoteId: publishedId, shareCount: 1, counted: true })
    const retry = await share(firstEvent).expect(200)
    assert.deepEqual(retry.body.data, { quoteId: publishedId, shareCount: 1, counted: false })

    const concurrentEvent = randomUUID()
    const sameEventRequests = await Promise.all(Array.from({ length: 8 }, (_, index) => share(randomUUID(), index % 2 ? 'telegram' : 'whatsapp')))
    assert(sameEventRequests.every((response) => response.status === 200))
    assert.equal(sameEventRequests.filter((response) => response.body.data.counted).length, 0)
    assert(sameEventRequests.every((response) => response.body.data.shareCount === 1))
    const anotherViewer = request.agent(app)
    const otherViewerShare = await share(concurrentEvent, 'telegram', publishedId, anotherViewer).expect(200)
    assert.deepEqual(otherViewerShare.body.data, { quoteId: publishedId, shareCount: 2, counted: true })
    await share(randomUUID(), 'whatsapp').expect(200)
    await share(concurrentEvent, 'telegram', randomUUID()).expect(404)

    const detail = await api.get(`/api/quotes/id/${publishedId}`).expect(200)
    assert.equal(Number(detail.body.data.share_count), 2)
    assert.equal(JSON.stringify(detail.body).includes('eventId'), false)

    await share('not-a-uuid').expect(400)
    await api.post(`/api/quotes/${publishedId}/share`).send({ eventId: randomUUID(), platform: 'unknown' }).expect(400)
    await api.post(`/api/quotes/${publishedId}/share`).send({ eventId: randomUUID(), platform: 'facebook', extra: true }).expect(400)
    for (const status of ['draft', 'retracted']) await share(randomUUID(), 'facebook', quotes[status]).expect(404)
    await share(randomUUID(), 'facebook', randomUUID()).expect(404)

    const limitResponses = await Promise.all(Array.from({ length: 70 }, () => share(randomUUID(), 'facebook')))
    assert(limitResponses.some((response) => response.status === 429))
    const persisted = await pool.query('SELECT share_count FROM quotes WHERE id=$1::uuid', [publishedId])
    assert.equal(Number(persisted.rows[0].share_count), 2)
  } catch (error) {
    await pool.query('DELETE FROM quotes WHERE id=ANY($1::uuid[])', [Object.values(quotes)])
    await closePool()
    throw error
  }
})
