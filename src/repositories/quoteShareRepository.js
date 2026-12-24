import { withTransaction } from '../config/pg.js'

export const recordPublishedQuoteShare = async ({ quoteId, eventId, platform }) => withTransaction(async (client) => {
  const { rows: quoteRows } = await client.query(
    "SELECT id, share_count FROM quotes WHERE id=$1::uuid AND status='published' FOR UPDATE",
    [quoteId]
  )
  if (!quoteRows[0]) return null

  const { rows: inserted } = await client.query(`
    INSERT INTO quote_share_events(event_id, quote_id, platform)
    VALUES($1::uuid, $2::uuid, $3)
    ON CONFLICT(event_id) DO NOTHING
    RETURNING event_id
  `, [eventId, quoteId, platform])

  if (!inserted.length) {
    const { rows: existing } = await client.query(
      'SELECT quote_id, platform FROM quote_share_events WHERE event_id=$1::uuid',
      [eventId]
    )
    if (!existing[0] || String(existing[0].quote_id) !== String(quoteId) || existing[0].platform !== platform) {
      return { conflict: true }
    }
    return { shareCount: Number(quoteRows[0].share_count), counted: false }
  }

  const { rows: updated } = await client.query(
    'UPDATE quotes SET share_count=share_count+1 WHERE id=$1::uuid RETURNING share_count',
    [quoteId]
  )
  return { shareCount: Number(updated[0].share_count), counted: true }
})
