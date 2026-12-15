import { getPool } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { withDatabaseErrorMapping } from '../db/errors.js'

const cols = `id, stripe_event_id AS "stripeEventId", type, processed_at AS "processedAt", created_at AS "createdAt", updated_at AS "updatedAt"`
const serialize = (row) => row && ({ ...row, id: String(row.id), _id: String(row.id) })
const db = (executor) => executor || getPool()

export const claimWebhookEvent = async ({ stripeEventId, type }, executor) => withDatabaseErrorMapping(async () => {
  const eventId = typeof stripeEventId === 'string' ? stripeEventId.trim() : ''
  const eventType = typeof type === 'string' ? type.trim() : ''
  if (!eventId || !eventType) throw Object.assign(new Error('stripeEventId and type are required'), { statusCode: 400, name: 'ValidationError' })
  const { rows } = await db(executor).query(`INSERT INTO webhook_events (id,stripe_event_id,type) VALUES ($1,$2,$3) ON CONFLICT (stripe_event_id) DO NOTHING RETURNING ${cols}`, [generateId(),eventId,eventType])
  return { claimed: rows.length === 1, event: serialize(rows[0]) }
})
export const findWebhookEvent = async (stripeEventId, executor) => {
  const { rows } = await db(executor).query(`SELECT ${cols} FROM webhook_events WHERE stripe_event_id=$1 LIMIT 1`, [String(stripeEventId)])
  return serialize(rows[0])
}
export const markWebhookEventProcessed = async (stripeEventId, processedAt = new Date(), executor) => {
  const { rows } = await db(executor).query(`UPDATE webhook_events SET processed_at=$2,updated_at=now() WHERE stripe_event_id=$1 RETURNING ${cols}`, [String(stripeEventId),processedAt])
  return serialize(rows[0])
}
export const deleteWebhookEvents = async (ids = [], executor) => {
  const values = [...new Set(ids.map(String))]
  if (!values.length) return 0
  const { rowCount } = await db(executor).query('DELETE FROM webhook_events WHERE stripe_event_id=ANY($1::text[])', [values])
  return rowCount
}
