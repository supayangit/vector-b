// Stripe service layer (Phase 3 â€” Milestone 4).
//
// Tier-based subscription engine (Free vs Premium). The client is created
// lazily and cached: the server must boot â€” and every non-billing route must
// keep working â€” even when STRIPE_SECRET_KEY is not configured, so billing
// calls fail fast with a StripeConfigError (mapped to HTTP 503 by the
// controller) instead of crashing the process at import time.

import Stripe from 'stripe'
import { FRONTEND_URL } from '../../config/env.js'
import { findUserById, mergeUserBilling } from '../../repositories/userRepository.js'

export class StripeConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'StripeConfigError'
  }
}

let stripeClient = null
let stripeClientKey = null

/** True when a secret key is present in the environment. */
export const isStripeConfigured = () => Boolean(process.env.STRIPE_SECRET_KEY)

/** Cached Stripe client (re-created if the key changes between calls). */
export const getStripe = () => {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) {
    throw new StripeConfigError(
      'Stripe is not configured on this server (STRIPE_SECRET_KEY missing).'
    )
  }
  if (!stripeClient || stripeClientKey !== key) {
    stripeClient = new Stripe(key)
    stripeClientKey = key
  }
  return stripeClient
}

const resolvePriceId = (priceId) => {
  const resolved = priceId || process.env.STRIPE_PREMIUM_PRICE_ID
  if (!resolved || typeof resolved !== 'string' || !resolved.startsWith('price_')) {
    throw new StripeConfigError(
      'A Stripe price id is required (pass priceId or set STRIPE_PREMIUM_PRICE_ID).'
    )
  }
  return resolved
}

const resolveOrigin = () => {
  const origin = process.env.STRIPE_SUCCESS_ORIGIN || FRONTEND_URL || 'http://localhost:3000'
  return String(origin).replace(/\/+$/, '')
}

/**
 * Finds or creates the Stripe Customer for a VECTOR user.
 *
 * Deterministic association (Phase: Stripe customer association):
 *   - the local user document caches billing.stripeCustomerId, so an existing
 *     customer is reused verbatim (verified against Stripe; a deleted
 *     customer falls through to creation),
 *   - a fresh customer is created with metadata.userId so EVERY later
 *     customer.subscription.* / invoice.* webhook can attribute itself back
 *     to the VECTOR user without trusting email matches.
 *
 * The local cache is updated on creation, so exactly one customer maps to one
 * user going forward. Callers must catch StripeConfigError (503) and Stripe
 * API errors.
 *
 * @param {string} userId   internal 24-character user id
 * @param {string} userEmail  billing email for the Stripe customer
 * @param {string} [userName] optional customer name
 * @returns {Promise<Stripe.Customer>}
 */
export const ensureStripeCustomer = async (userId, userEmail, userName) => {
  if (!userId || typeof userId !== 'string' || !/^[a-f0-9]{24}$/i.test(userId)) {
    throw Object.assign(new Error('A valid userId is required to resolve a Stripe customer.'), {
      statusCode: 400,
    })
  }
  if (!userEmail || typeof userEmail !== 'string') {
    throw Object.assign(new Error('A user email is required to resolve a Stripe customer.'), {
      statusCode: 400,
    })
  }

  const stripe = getStripe()

  // 1. Local cache â†’ verify the customer still exists in Stripe.
  const user = await findUserById(userId)
  const cachedCustomerId = user?.billing?.stripeCustomerId
  if (cachedCustomerId) {
    try {
      const existing = await stripe.customers.retrieve(cachedCustomerId)
      if (existing && !existing.deleted) return existing
      console.warn(`[BILLING] cached customer ${cachedCustomerId} was deleted in Stripe â€” recreating`)
    } catch (error) {
      console.warn(`[BILLING] cached customer ${cachedCustomerId} not found (${error?.message}) â€” recreating`)
    }
  }

  // 2. Create (metadata.userId makes every later webhook attributable).
  const customer = await stripe.customers.create({
    email: userEmail,
    ...(userName ? { name: userName } : {}),
    metadata: { userId },
  })

  // 3. Cache locally so the next checkout/portal reuses it.
  await mergeUserBilling(userId, { stripeCustomerId: customer.id })

  console.log(`[BILLING] customer_created userId=${userId} stripeCustomerId=${customer.id}`)
  return customer
}

/**
 * Creates a Stripe Checkout session for the Premium subscription.
 *
 * `userId` is embedded TWICE on purpose:
 *   - `client_reference_id` â€” the canonical, documented field for linking a
 *     checkout to an internal user,
 *   - `metadata.userId` + `subscription_data.metadata.userId` â€” the
 *     subscription itself carries the userId so later
 *     customer.subscription.* webhooks can attribute updates even when the
 *     checkout session is long gone.
 *
 * @param {string} userId  internal 24-character user id
 * @param {string} userEmail  pre-fills the checkout email
 * @param {string} [priceId]  Stripe price id; falls back to STRIPE_PREMIUM_PRICE_ID
 * @returns {Promise<Stripe.Checkout.Session>} the created session (.url is the hosted checkout link)
 */
export const createCheckoutSession = async (userId, userEmail, priceId, userName) => {
  if (!userId || typeof userId !== 'string' || !/^[a-f0-9]{24}$/i.test(userId)) {
    throw Object.assign(new Error('A valid userId is required to create a checkout session.'), {
      statusCode: 400,
    })
  }
  if (!userEmail || typeof userEmail !== 'string') {
    throw Object.assign(new Error('A user email is required to create a checkout session.'), {
      statusCode: 400,
    })
  }

  const origin = resolveOrigin()
  const stripe = getStripe()

  // Persistent customer association (reused across checkouts â€” see
  // ensureStripeCustomer). metadata.userId keeps later subscription/invoice
  // webhooks attributable to the VECTOR user.
  const customer = await ensureStripeCustomer(userId, userEmail, userName)

  console.log(`[BILLING] checkout_created userId=${userId} customerId=${customer.id}`)

  return stripe.checkout.sessions.create({
    mode: 'subscription',
    client_reference_id: userId,
    metadata: { userId },
    subscription_data: { metadata: { userId } },
    customer: customer.id,
    line_items: [{ price: resolvePriceId(priceId), quantity: 1 }],
    success_url: `${origin}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/billing/cancel`,
  })
}

/**
 * Creates a Stripe Customer Portal session so the user can manage payment
 * methods and cancel/downgrade their subscription.
 *
 * @param {string} customerId  Stripe customer id (cus_...) stored on the user
 * @returns {Promise<Stripe.BillingPortal.Session>} the portal session (.url is the hosted portal link)
 */
export const createPortalSession = async (customerId) => {
  if (!customerId || typeof customerId !== 'string' || !customerId.startsWith('cus_')) {
    throw Object.assign(new Error('A Stripe customer id is required to open the billing portal.'), {
      statusCode: 400,
    })
  }

  const origin = resolveOrigin()
  const stripe = getStripe()

  return stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: `${origin}/pricing?portal=returned`,
  })
}

/**
 * Retrieves a subscription directly from Stripe (used by the webhook handler
 * to hydrate current_period_end after checkout). Callers must catch â€” a
 * transient Stripe failure must not fail the whole webhook.
 *
 * @param {string} subscriptionId  Stripe subscription id (sub_...)
 */
export const retrieveSubscription = async (subscriptionId) => {
  if (!subscriptionId || typeof subscriptionId !== 'string') return null
  return getStripe().subscriptions.retrieve(subscriptionId)
}

/**
 * Retrieves a Checkout Session from Stripe (used by the success page's
 * verify-session endpoint). Callers handle Stripe errors themselves â€” a
 * missing session surfaces as statusCode 404 / code 'resource_missing'; a
 * missing STRIPE_SECRET_KEY as StripeConfigError.
 *
 * @param {string} sessionId  Stripe checkout session id (cs_...)
 * @returns {Promise<Stripe.Checkout.Session>}
 */
export const retrieveCheckoutSession = async (sessionId) => {
  if (!sessionId || typeof sessionId !== 'string' || !sessionId.startsWith('cs_')) {
    throw Object.assign(new Error('A valid Stripe checkout session id is required.'), {
      statusCode: 400,
    })
  }
  return getStripe().checkout.sessions.retrieve(sessionId)
}

