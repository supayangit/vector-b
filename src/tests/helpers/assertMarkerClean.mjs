import assert from 'node:assert/strict'
import { getPool } from '../../config/pg.js'

export const assertMarkerClean = async (prefix) => {
  const pool = getPool()
  const checks = [
    ['users', `SELECT count(*)::int n FROM "user" WHERE email LIKE $1 OR name LIKE $1`],
    ['subscriptions', `SELECT count(*)::int n FROM subscriptions WHERE stripe_customer_id LIKE $1 OR stripe_subscription_id LIKE $1`],
    ['webhook events', `SELECT count(*)::int n FROM webhook_events WHERE stripe_event_id LIKE $1 OR type LIKE $1`],
    ['admin activities', `SELECT count(*)::int n FROM admin_activities WHERE action LIKE $1`],
    ['telemetry', `SELECT count(*)::int n FROM telemetry WHERE session_token LIKE $1`],
  ]
  for (const [label, sql] of checks) {
    const { rows } = await pool.query(sql, [`${prefix}%`])
    assert.equal(rows[0].n, 0, `leftover ${label} for marker ${prefix}`)
  }
  return true
}
