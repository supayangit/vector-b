import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createQuoteShareEventId, recordQuoteShare } from '../services/quoteShareService.js'

test('quote share service rejects invalid UUIDs and platforms before database access', async () => {
  await assert.rejects(recordQuoteShare({ quoteId: 'bad-id', eventId: randomUUID(), platform: 'facebook', actorId: 'user:test' }), { statusCode: 400 })
  await assert.rejects(recordQuoteShare({ quoteId: randomUUID(), eventId: 'bad-event', platform: 'facebook', actorId: 'user:test' }), { statusCode: 400 })
  await assert.rejects(recordQuoteShare({ quoteId: randomUUID(), eventId: randomUUID(), platform: 'unknown', actorId: 'user:test' }), { statusCode: 400 })
  await assert.rejects(recordQuoteShare({ quoteId: randomUUID(), eventId: randomUUID(), platform: 'facebook' }), { statusCode: 503 })
})

test('share event identity is stable for a viewer and article but differs by viewer or article', () => {
  const quoteId = randomUUID()
  const eventId = createQuoteShareEventId({ quoteId, actorId: 'user:viewer-one' })
  assert.equal(createQuoteShareEventId({ quoteId, actorId: 'user:viewer-one' }), eventId)
  assert.notEqual(createQuoteShareEventId({ quoteId, actorId: 'user:viewer-two' }), eventId)
  assert.notEqual(createQuoteShareEventId({ quoteId: randomUUID(), actorId: 'user:viewer-one' }), eventId)
})
