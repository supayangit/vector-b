import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { recordQuoteShare } from '../services/quoteShareService.js'

test('quote share service rejects invalid UUIDs and platforms before database access', async () => {
  await assert.rejects(recordQuoteShare({ quoteId: 'bad-id', eventId: randomUUID(), platform: 'facebook' }), { statusCode: 400 })
  await assert.rejects(recordQuoteShare({ quoteId: randomUUID(), eventId: 'bad-event', platform: 'facebook' }), { statusCode: 400 })
  await assert.rejects(recordQuoteShare({ quoteId: randomUUID(), eventId: randomUUID(), platform: 'unknown' }), { statusCode: 400 })
})
