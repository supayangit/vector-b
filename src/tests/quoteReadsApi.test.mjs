import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import app from '../app.js'
import { closePool, getPool } from '../config/pg.js'

const api = request(app)
const marker = `quote-read-${randomUUID()}`
const quotes = {}

test('published article reads are persisted atomically and deduplicated by page event', async (t) => {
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
    const read = (eventId, id = publishedId) => api.post(`/api/quotes/${id}/read`).send({ eventId })
    const firstEvent = randomUUID()
    const first = await read(firstEvent).expect(200)
    assert.deepEqual(first.body.data, { quoteId: publishedId, readCount: 1, counted: true })
    const retry = await read(firstEvent).expect(200)
    assert.deepEqual(retry.body.data, { quoteId: publishedId, readCount: 1, counted: false })

    const repeatedLoad = await read(randomUUID()).expect(200)
    assert.equal(repeatedLoad.body.data.readCount, 2)
    assert.equal(repeatedLoad.body.data.counted, true)

    const concurrentEvent = randomUUID()
    const sameEventRequests = await Promise.all(Array.from({ length: 8 }, () => read(concurrentEvent)))
    assert(sameEventRequests.every((response) => response.status === 200))
    assert.equal(sameEventRequests.filter((response) => response.body.data.counted).length, 1)
    const distinctEvents = await Promise.all(Array.from({ length: 6 }, () => read(randomUUID())))
    assert(distinctEvents.every((response) => response.status === 200))
    const persisted = await pool.query('SELECT read_count FROM quotes WHERE id=$1::uuid', [publishedId])
    assert.equal(Number(persisted.rows[0].read_count), 9)

    await read('not-a-uuid').expect(400)
    await api.post('/api/quotes/not-a-uuid/read').send({ eventId: randomUUID() }).expect(400)
    await api.post(`/api/quotes/${publishedId}/read`).send({ eventId: randomUUID(), readCount: 999 }).expect(400)
    for (const status of ['draft', 'retracted']) await read(randomUUID(), quotes[status]).expect(404)
    await read(randomUUID(), randomUUID()).expect(404)

    const interactionState = await api.get(`/api/quotes/${publishedId}/interactions`).expect(200)
    assert.equal(interactionState.body.success, true)
    await api.get('/api/video-interactions?type=liked').expect(401)

    // The dedicated limiter counts malformed requests before controller validation.
    const limitResponses = await Promise.all(Array.from({ length: 70 }, () =>
      api.post(`/api/quotes/${publishedId}/read`).send({ eventId: randomUUID(), extra: true })
    ))
    assert(limitResponses.some((response) => response.status === 429))
    const afterLimit = await pool.query('SELECT read_count FROM quotes WHERE id=$1::uuid', [publishedId])
    assert.equal(Number(afterLimit.rows[0].read_count), 9)
  } catch (error) {
    await pool.query('DELETE FROM quotes WHERE id=ANY($1::uuid[])', [Object.values(quotes)])
    await closePool()
    throw error
  }
})
