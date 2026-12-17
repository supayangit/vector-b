// Subscription synchronization service (Phase 3 â€” Milestone 4 upgrade).
//
// The ONLY module allowed to write billing state. Every Stripe webhook path
// funnels a subscription snapshot through syncSubscriptionFromStripe, which:
//   1. normalizes the Stripe subscription (or a minimal fallback stub),
//   2. upserts the canonical Subscription document by stripeSubscriptionId,
//   3. projects the same snapshot onto User.billing (the cache Better Auth's
//      session passthrough delivers to the frontend and legacy gating reads).
//
// Upserts are idempotent: replaying the same snapshot converges to the same
// state, so webhook retries / duplicate deliveries cannot create duplicates.

import { upsertSubscriptionByStripeId } from '../../repositories/subscriptionRepository.js'
import { withTransaction } from '../../config/pg.js'
import { findUserById, findUserByStripeCustomerId, findUserByStripeSubscriptionId, mergeUserBilling } from '../../repositories/userRepository.js'

/**
 * Subscription statuses that keep Premium access (existing product policy,
 * carried over from the original billing controller):
 *   active   â†’ premium
 *   trialing â†’ premium
 *   past_due â†’ premium (deliberate grace: Stripe keeps retrying the card;
 *              access is not pulled mid-retry)
 * Everything else (canceled, unpaid, incomplete, incomplete_expired, paused)
 * drops to Free. In Stripe's cancel-at-period-end flow the status STAYS
 * 'active' (with cancel_at_period_end = true) until the period actually
 * ends, so no paying user loses access early.
 */
export const PREMIUM_STATUSES = new Set(['active', 'trialing', 'past_due'])

const asId = (value) => (typeof value === 'string' ? value : value?.id || null)

const toEpochDate = (seconds) => {
  const n = Number(seconds)
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : null
}

/**
 * Normalizes a Stripe subscription object (or the minimal { id, status } stub
 * used when the subscriptions.retrieve call is skipped) into the flat shape
 * the Subscription model expects. Never throws on unexpected shapes â€” missing
 * fields become null and the upsert still converges.
 */
export const normalizeStripeSubscription = (subscription) => {
  const items = Array.isArray(subscription?.items?.data) ? subscription.items.data : []
  const priceId = asId(items[0]?.price)
  const canceledStatuses = new Set(['canceled', 'unpaid'])
  return {
    subscriptionId: subscription?.id || null,
    customerId: asId(subscription?.customer),
    priceId: typeof priceId === 'string' ? priceId : null,
    status: typeof subscription?.status === 'string' ? subscription.status : null,
    currentPeriodStart: toEpochDate(subscription?.current_period_start),
    currentPeriodEnd: toEpochDate(subscription?.current_period_end),
    cancelAtPeriodEnd: Boolean(subscription?.cancel_at_period_end),
    // Stripe reports canceled_at for ended subscriptions; fall back to now so
    // the field is always meaningful once a subscription is gone.
    canceledAt:
      canceledStatuses.has(subscription?.status)
        ? toEpochDate(subscription?.canceled_at) || new Date()
        : null,
  }
}

/**
 * Resolves the VECTOR user a subscription event belongs to. Preference order:
 *   1. subscription.metadata.userId (embedded at checkout â€” canonical),
 *   2. billing.stripeSubscriptionId (already linked),
 *   3. billing.stripeCustomerId (portal-created subscriptions / relink).
 */
export const findUserForSubscription = async (subscription) => {
  const metadataUserId = subscription?.metadata?.userId
  if (metadataUserId && /^[0-9a-f]{24}$/i.test(metadataUserId)) {
    const byMetadata = await findUserById(metadataUserId)
    if (byMetadata) return byMetadata
  }
  if (subscription?.id) {
    const bySubscriptionId = await findUserByStripeSubscriptionId(subscription.id)
    if (bySubscriptionId) return bySubscriptionId
  }
  if (subscription?.customer) {
    return findUserByStripeCustomerId(asId(subscription.customer))
  }
  return null
}

/**
 * Idempotently persists one Stripe subscription snapshot:
 *   - canonical Subscription upsert (by stripeSubscriptionId),
 *   - User.billing projection update (session-facing cache).
 *
 * @param {object} params
 * @param {string} params.userId        VECTOR user id (24-character hex)
 * @param {string} params.customerId    Stripe customer id (cus_...)
 * @param {object} params.subscription  Stripe subscription object or { id, status } stub
 * @returns {{ subscription: object|null, user: object|null, tier: string }}
 */
export const syncSubscriptionFromStripe = async ({ userId, customerId, subscription }) => {
  const normalized = normalizeStripeSubscription(subscription)
  if (!normalized.subscriptionId || !/^[0-9a-f]{24}$/i.test(String(userId || ''))) {
    return { subscription: null, user: null, tier: 'free' }
  }

  const tier = PREMIUM_STATUSES.has(normalized.status) ? 'premium' : 'free'

  // 1. Canonical projection â€” upsert keyed on the immutable subscription id.
  // Both records are Postgres-backed now; keep the canonical projection and
  // the session-facing billing JSON atomic.
  const { subscription: subscriptionDoc, user } = await withTransaction(async (tx) => {
    const subscription = await upsertSubscriptionByStripeId({
      userId: String(userId),
      stripeCustomerId: customerId || normalized.customerId,
      stripeSubscriptionId: normalized.subscriptionId,
      stripePriceId: normalized.priceId,
      plan: 'premium',
      status: normalized.status,
      currentPeriodStart: normalized.currentPeriodStart,
      currentPeriodEnd: normalized.currentPeriodEnd,
      cancelAtPeriodEnd: normalized.cancelAtPeriodEnd,
      canceledAt: normalized.canceledAt,
    }, tx)
    const projectedUser = await mergeUserBilling(userId, {
      stripeCustomerId: customerId || normalized.customerId,
      stripeSubscriptionId: normalized.subscriptionId,
      subscriptionStatus: normalized.status,
      ...(normalized.currentPeriodEnd ? { currentPeriodEnd: normalized.currentPeriodEnd } : {}),
      cancelAtPeriodEnd: normalized.cancelAtPeriodEnd,
      tier,
    }, tx)
    return { subscription, user: projectedUser }
  })

  if (!user) return { subscription: null, user: null, tier: 'free' }

  return { subscription: subscriptionDoc, user, tier }
}


