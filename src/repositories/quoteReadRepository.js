import { withTransaction } from '../config/pg.js'

export const recordPublishedQuoteRead = async ({ quoteId, eventId }) => withTransaction(async (client) => {
  const { rows: quoteRows } = await client.query(
    "SELECT id, read_count FROM quotes WHERE id=$1::uuid AND status='published' FOR UPDATE",
    [quoteId]
  )
  if (!quoteRows[0]) return null

  const { rows: inserted } = await client.query(`
    INSERT INTO quote_read_events(event_id, quote_id)
    VALUES($1::uuid, $2::uuid)
    ON CONFLICT(event_id) DO NOTHING
    RETURNING event_id
  `, [eventId, quoteId])

  if (!inserted.length) {
    const { rows: existing } = await client.query(
      'SELECT quote_id FROM quote_read_events WHERE event_id=$1::uuid',
      [eventId]
    )
    if (!existing[0] || String(existing[0].quote_id) !== String(quoteId)) {
      return { conflict: true }
    }
    return { readCount: Number(quoteRows[0].read_count), counted: false }
  }

  const { rows: updated } = await client.query(
    'UPDATE quotes SET read_count=read_count+1 WHERE id=$1::uuid RETURNING read_count',
    [quoteId]
  )
  return { readCount: Number(updated[0].read_count), counted: true }
})
