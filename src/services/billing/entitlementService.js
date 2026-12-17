// Entitlement service (Phase 3 â€” Milestone 4 upgrade).
//
// The SINGLE authority for "is this user Premium?". No controller, middleware
// or client may interpret subscription/billing state on its own â€” everything
// asks getUserEntitlement(userId).
//
// Resolution order:
//   1. Subscription document (canonical projection, written only by
//      subscriptionService.syncSubscriptionFromStripe),
//   2. legacy User.billing fallback (documents created before the
//      Subscription model existed / direct test seeds).
//   3. neither â†’ Free.
//
// POLICY (documented, deliberate):
//   - active   â†’ premium, UNLESS currentPeriodEnd lapsed more than
//                STALE_PERIOD_GRACE_MS ago (protects against missed webhooks;
//                Stripe's own dunning cancels long-overdue subscriptions).
//   - trialing â†’ premium (same stale guard).
//   - past_due â†’ premium (grace â€” matches the original PREMIUM_STATUSES
//                policy: access is not pulled while Stripe retries the card).
//   - canceled / unpaid / incomplete / incomplete_expired / paused â†’ free.
//                Stripe only flips the status to 'canceled' once the paid
//                period actually ends in the cancel-at-period-end flow, so
//                no paying user loses access early (cancelAtPeriodEnd stays
//                'active' in Stripe until then).
//   - unknown / null status â†’ free (fail closed).

import { findSubscriptionByUserId } from '../../repositories/subscriptionRepository.js'
import { findUserById } from '../../repositories/userRepository.js'
import { isAdminRole } from '../../middlewares/authMiddleware.js'

// Grace window protecting against missed/delayed webhooks: an 'active'
// subscription whose currentPeriodEnd lapsed longer than this is treated as
// expired regardless of the (stale) status.
const STALE_PERIOD_GRACE_MS = 24 * 60 * 60 * 1000

const PREMIUM_STATUSES = new Set(['active', 'trialing', 'past_due'])

export const FREE_ENTITLEMENT = Object.freeze({
  tier: 'free',
  premium: false,
  status: null,
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
})

/**
 * Derives an entitlement from a normalized billing state. Pure â€” unit-testable
 * without a database.
 */
export const deriveEntitlement = ({ status, currentPeriodEnd, cancelAtPeriodEnd }) => {
  if (!status) return FREE_ENTITLEMENT

  const base = {
    status,
    currentPeriodEnd: currentPeriodEnd || null,
    cancelAtPeriodEnd: Boolean(cancelAtPeriodEnd),
  }

  if (!PREMIUM_STATUSES.has(status)) {
    return { tier: 'free', premium: false, ...base }
  }

  const isStale =
    (status === 'active' || status === 'trialing') &&
    currentPeriodEnd instanceof Date &&
    Date.now() > currentPeriodEnd.getTime() + STALE_PERIOD_GRACE_MS

  if (isStale) {
    // Stale 'active' â€” the period ended and no renewal webhook arrived. Fail
    // closed rather than granting access from a stale status.
    return { tier: 'free', premium: false, ...base }
  }

  return { tier: 'premium', premium: true, ...base }
}

/**
 * Resolves the EFFECTIVE Premium entitlement for a VECTOR user id.
 *
 * effectivePremium = isAdminRole(role) OR validSubscriptionEntitlement
 *
 * ADMIN BYPASS (authorization/product-access â€” NOT a Stripe subscription):
 * callers that enforce ACCESS pass the authenticated user's role via
 * options.role; admins resolve to Premium immediately, with `status: null`
 * so no consumer can mistake the result for a real Stripe subscription, and
 * with no database requirement whatsoever (no Subscription lookup, no fake
 * records). Billing-facing callers (e.g. the duplicate-checkout guard)
 * deliberately omit options.role so their decisions stay purely
 * subscription-based.
 *
 * For everyone else the resolution order is unchanged:
 *   1. Subscription document (canonical projection, written only by
 *      subscriptionService.syncSubscriptionFromStripe),
 *   2. legacy User.billing fallback (documents created before the
 *      Subscription model existed / direct test seeds).
 *   3. neither â†’ Free.
 *
 * @param {string} userId  Better Auth 24-character user id
 * @param {{ role?: string }} [options]  optional caller role for the admin bypass
 * @returns {Promise<{ tier: 'premium'|'free', premium: boolean, status: string|null,
 *                     currentPeriodEnd: Date|null, cancelAtPeriodEnd: boolean }>}
 */
export const getUserEntitlement = async (userId, options = {}) => {
  // ADMIN BYPASS â€” short-circuits before any database work. Fail-permissive
  // ONLY for the declared admin roles; every other role falls through to the
  // strict subscription entitlement below (fail closed).
  if (isAdminRole(options?.role)) {
    return {
      tier: 'premium',
      premium: true,
      status: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    }
  }

  if (!userId || !/^[0-9a-f]{24}$/i.test(String(userId))) {
    return FREE_ENTITLEMENT
  }

  // 1. Canonical projection.
  const subscription = await findSubscriptionByUserId(String(userId))
  if (subscription) {
    return deriveEntitlement({
      status: subscription.status,
      currentPeriodEnd: subscription.currentPeriodEnd,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
    })
  }

  // 2. Legacy fallback â€” the User.billing cache (pre-Subscription data or
  //    directly seeded documents). Same policy applied to the cached status.
  const user = await findUserById(String(userId))
  const billing = user?.billing
  if (!billing) return FREE_ENTITLEMENT

  const status =
    billing.subscriptionStatus || (billing.tier === 'premium' ? 'active' : null)

  return deriveEntitlement({
    status,
    currentPeriodEnd: billing.currentPeriodEnd ? new Date(billing.currentPeriodEnd) : null,
    cancelAtPeriodEnd: false, // cancel-at-period-end is only tracked on Subscription
  })
}

export default { getUserEntitlement, deriveEntitlement, FREE_ENTITLEMENT }

