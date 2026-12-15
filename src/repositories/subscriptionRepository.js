import { getPool } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { withDatabaseErrorMapping } from '../db/errors.js'

const statuses = new Set(['active', 'trialing', 'past_due', 'canceled', 'unpaid', 'incomplete', 'incomplete_expired', 'paused'])
const cols = `id, user_id AS "userId", stripe_customer_id AS "stripeCustomerId", stripe_subscription_id AS "stripeSubscriptionId", stripe_price_id AS "stripePriceId", plan, status, current_period_start AS "currentPeriodStart", current_period_end AS "currentPeriodEnd", cancel_at_period_end AS "cancelAtPeriodEnd", canceled_at AS "canceledAt", created_at AS "createdAt", updated_at AS "updatedAt"`
const serialize = (row) => row && ({ ...row, id: String(row.id), _id: String(row.id), userId: String(row.userId) })
const db = (executor) => executor || getPool()
const clean = (value, field, required = false) => {
  if (value == null) { if (required) throw Object.assign(new Error(`${field} is required`), { statusCode: 400, name: 'ValidationError' }); return null }
  if (typeof value !== 'string') throw Object.assign(new Error(`${field} must be a string`), { statusCode: 400, name: 'ValidationError' })
  const result = value.trim()
  if (!result && required) throw Object.assign(new Error(`${field} is required`), { statusCode: 400, name: 'ValidationError' })
  return result || null
}
const normalize = (data = {}) => {
  const status = data.status == null ? null : clean(data.status, 'status')
  if (status && !statuses.has(status)) throw Object.assign(new Error(`Invalid subscription status: ${status}`), { statusCode: 400, name: 'ValidationError' })
  const plan = data.plan == null ? 'premium' : clean(data.plan, 'plan')
  if (plan !== 'premium') throw Object.assign(new Error(`Invalid subscription plan: ${plan}`), { statusCode: 400, name: 'ValidationError' })
  return {
    userId: clean(data.userId, 'userId', true), stripeCustomerId: clean(data.stripeCustomerId, 'stripeCustomerId', true),
    stripeSubscriptionId: clean(data.stripeSubscriptionId, 'stripeSubscriptionId', true), stripePriceId: clean(data.stripePriceId, 'stripePriceId'),
    plan, status, currentPeriodStart: data.currentPeriodStart ?? null, currentPeriodEnd: data.currentPeriodEnd ?? null,
    cancelAtPeriodEnd: data.cancelAtPeriodEnd ?? false, canceledAt: data.canceledAt ?? null,
  }
}

export const findSubscriptionByUserId = async (userId, executor) => {
  const { rows } = await db(executor).query(`SELECT ${cols} FROM subscriptions WHERE user_id=$1 LIMIT 1`, [String(userId)])
  return serialize(rows[0])
}
export const findSubscriptionByStripeId = async (stripeSubscriptionId, executor) => {
  const { rows } = await db(executor).query(`SELECT ${cols} FROM subscriptions WHERE stripe_subscription_id=$1 LIMIT 1`, [String(stripeSubscriptionId)])
  return serialize(rows[0])
}
export const countSubscriptions = async (filters = {}, executor) => {
  const column = filters.userId != null ? 'user_id' : filters.stripeSubscriptionId != null ? 'stripe_subscription_id' : null
  const value = column === 'user_id' ? filters.userId : filters.stripeSubscriptionId
  const { rows } = await db(executor).query(`SELECT count(*)::int AS count FROM subscriptions${column ? ` WHERE ${column}=$1` : ''}`, column ? [String(value)] : [])
  return rows[0].count
}
export const upsertSubscriptionByStripeId = async (data, executor) => withDatabaseErrorMapping(async () => {
  const v = normalize(data)
  const { rows } = await db(executor).query(
    `INSERT INTO subscriptions (id,user_id,stripe_customer_id,stripe_subscription_id,stripe_price_id,plan,status,current_period_start,current_period_end,cancel_at_period_end,canceled_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (stripe_subscription_id) DO UPDATE SET user_id=EXCLUDED.user_id,stripe_customer_id=EXCLUDED.stripe_customer_id,stripe_price_id=EXCLUDED.stripe_price_id,plan=EXCLUDED.plan,status=EXCLUDED.status,current_period_start=EXCLUDED.current_period_start,current_period_end=EXCLUDED.current_period_end,cancel_at_period_end=EXCLUDED.cancel_at_period_end,canceled_at=EXCLUDED.canceled_at,updated_at=now()
     RETURNING ${cols}`,
    [generateId(),v.userId,v.stripeCustomerId,v.stripeSubscriptionId,v.stripePriceId,v.plan,v.status,v.currentPeriodStart,v.currentPeriodEnd,v.cancelAtPeriodEnd,v.canceledAt],
  )
  return serialize(rows[0])
})
export const createSubscription = async (data, executor) => {
  const v = normalize(data)
  return withDatabaseErrorMapping(async () => {
    const { rows } = await db(executor).query(`INSERT INTO subscriptions (id,user_id,stripe_customer_id,stripe_subscription_id,stripe_price_id,plan,status,current_period_start,current_period_end,cancel_at_period_end,canceled_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${cols}`,
      [generateId(),v.userId,v.stripeCustomerId,v.stripeSubscriptionId,v.stripePriceId,v.plan,v.status,v.currentPeriodStart,v.currentPeriodEnd,v.cancelAtPeriodEnd,v.canceledAt])
    return serialize(rows[0])
  })
}
export const deleteSubscriptions = async ({ userId, stripeSubscriptionId } = {}, executor) => {
  if (!userId && !stripeSubscriptionId) return 0
  const field = userId ? 'user_id' : 'stripe_subscription_id'
  const { rowCount } = await db(executor).query(`DELETE FROM subscriptions WHERE ${field}=$1`, [String(userId || stripeSubscriptionId)])
  return rowCount
}
