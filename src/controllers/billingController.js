// Billing controller (Phase 3 — Milestone 4, upgraded).
//
// ORCHESTRATION ONLY. All billing WRITES live in
// services/billing/subscriptionService.js; all tier POLICY lives in
// services/billing/entitlementService.js. This module:
//   - handleStripeWebhook: signature-verified, IDEMPOTENT (WebhookEvent
//     ledger) Stripe event ingestion that syncs Subscription + User.billing,
//   - POST /billing/checkout: hosted Checkout session for Premium
//     (409 when the user already has an active subscription),
//   - POST /billing/portal: Customer Portal session,
//   - GET  /billing/entitlement: the frontend's single billing read,
//   - GET  /billing/verify-session?session_id=...: post-checkout ownership +
//     completion verification that reconciles through the same sync the
//     webhook runs (the redirect can beat webhook delivery; locally no
//     webhook may arrive at all).
//
// WEBHOOK BODY CONTRACT (critical): Stripe signature verification needs the
// RAW request body — app.js parses ONLY /api/billing/webhook with
// express.raw() BEFORE the global express.json() can consume the stream, so
// req.body arrives here as a Buffer. If that ever regresses, the handler
// fails loudly instead of silently accepting unverified payloads.

import { isValidId, normalizeLegacyId } from '../utils/id.js'
import { findUserByEmail, findUserById } from '../repositories/userRepository.js'
import { claimWebhookEvent, findWebhookEvent, markWebhookEventProcessed } from '../repositories/webhookEventRepository.js'
import {
  createCheckoutSession as createStripeCheckoutSession,
  createPortalSession as createStripePortalSession,
  getStripe,
  isStripeConfigured,
  retrieveCheckoutSession,
  retrieveSubscription,
  StripeConfigError,
} from '../services/billing/stripeService.js'
import {
  findUserForSubscription,
  syncSubscriptionFromStripe,
} from '../services/billing/subscriptionService.js'
import { getUserEntitlement } from '../services/billing/entitlementService.js'

const asId = (value) => (typeof value === 'string' ? value : value?.id || null)

const resolveUserId = (req) => String(req.user?.id || req.user?._id || '')
// checkout.session.completed — link customer + subscription, unlock Premium.
const handleCheckoutCompleted = async (session) => {
  const rawUserId = session.client_reference_id || session.metadata?.userId
  const customerId = asId(session.customer)

  if (!rawUserId || !customerId) {
    console.warn('[BILLING] checkout.session.completed without client_reference_id/customer — skipping (will not retry)')
    return { handled: false }
  }
  const userId = normalizeLegacyId(rawUserId)
  if (!userId) {
    console.warn(`[BILLING] checkout.session.completed with invalid user id=${rawUserId} — skipping`)
    return { handled: false }
  }

  // Hydrate period end / status directly when possible; on Stripe failure the
  // stub below still unlocks Premium, and the following
  // customer.subscription.updated webhook completes the picture.
  let subscription = null
  if (session.subscription) {
    try {
      subscription = await retrieveSubscription(session.subscription)
    } catch (error) {
      console.warn(`[BILLING] could not retrieve subscription ${session.subscription}: ${error?.message}`)
    }
  }

  const { user, tier } = await syncSubscriptionFromStripe({
    userId,
    customerId,
    subscription: subscription || { id: session.subscription, status: 'active' },
  })

  if (!user) {
    console.warn(`[BILLING] checkout.session.completed for unknown user=${userId} — skipping (will not retry)`)
    return { handled: false }
  }

  console.log(
    `[BILLING] subscription_created user=${userId} customer=${customerId} sub=${subscription?.id || session.subscription} status=${subscription?.status || 'active'} tier=${tier}`
  )
  return { handled: true }
}

// customer.subscription.created / .updated / .deleted — sync status, period,
// cancel-at-period-end and tier onto the Subscription projection.
const handleSubscriptionChange = async (subscription, { canceled = false } = {}) => {
  const user = await findUserForSubscription(subscription)
  if (!user) {
    console.warn(`[BILLING] subscription event for unlinked subscription=${subscription?.id} — skipping (will not retry)`)
    return { handled: false }
  }

  const { tier } = await syncSubscriptionFromStripe({
    userId: String(user._id),
    customerId: asId(subscription.customer),
    subscription,
  })

  console.log(
    `[BILLING] subscription_${canceled ? 'canceled' : 'updated'} user=${String(user._id)} sub=${subscription.id} status=${subscription.status} cancelAtPeriodEnd=${Boolean(subscription.cancel_at_period_end)} tier=${tier}`
  )
  return { handled: true }
}

// invoice.paid / invoice.payment_failed — renewals and dunning. The invoice
// only carries ids, so the authoritative subscription is re-fetched from
// Stripe; a transient retrieve failure is logged and the event acked (Stripe
// also emits customer.subscription.updated, which keeps state current).
const handleInvoiceEvent = async (invoice, { failed = false } = {}) => {
  const subscriptionId = invoice?.subscription
  if (!subscriptionId) {
    console.log(`[BILLING] invoice event for non-subscription invoice=${invoice?.id} — ignored`)
    return { handled: false }
  }

  let subscription = null
  try {
    subscription = await retrieveSubscription(subscriptionId)
  } catch (error) {
    console.warn(`[BILLING] could not retrieve subscription ${subscriptionId} for invoice=${invoice?.id}: ${error?.message}`)
    return { handled: false }
  }

  const user = await findUserForSubscription(subscription)
  if (!user) {
    console.warn(`[BILLING] invoice event for unlinked subscription=${subscriptionId} — skipping`)
    return { handled: false }
  }

  const { tier } = await syncSubscriptionFromStripe({
    userId: String(user._id),
    customerId: asId(subscription.customer),
    subscription,
  })

  if (failed) {
    console.log(
      `[BILLING] payment_failed user=${String(user._id)} sub=${subscriptionId} status=${subscription.status} attempt=${invoice.attempt_count ?? '?'} tier=${tier}`
    )
  } else {
    console.log(
      `[BILLING] subscription_updated user=${String(user._id)} sub=${subscriptionId} status=${subscription.status} reason=renewal tier=${tier}`
    )
  }
  return { handled: true }
}

/**
 * POST /api/billing/webhook (public — secured by the Stripe signature)
 *
 * Idempotent event processing (WebhookEvent ledger):
 *   verify signature (RAW body)
 *     → claim stripeEventId (unique index — atomic)
 *       → duplicate already processed? ack 200 { received, duplicate: true }
 *       → claimed but unprocessed (previous attempt crashed)? reprocess
 *     → dispatch handler
 *     → mark processedAt
 *   any handler failure → 5xx (Stripe retries; the row stays unprocessed so
 *   the retry re-runs the handler). All upserts converge, so replays are safe.
 *
 * Handled: checkout.session.completed, customer.subscription.created|updated|deleted,
 *          invoice.paid, invoice.payment_failed.
 * Unknown types are acked so Stripe stops retrying (not ledgered — no side effects).
 */
export const handleStripeWebhook = async (req, res) => {
  if (!isStripeConfigured() || !process.env.STRIPE_WEBHOOK_SECRET) {
    return res.status(503).json({
      success: false,
      message: 'Stripe webhooks are not configured on this server (STRIPE_WEBHOOK_SECRET missing).',
    })
  }

  const signature = req.headers['stripe-signature']
  if (!signature) {
    return res.status(400).json({ success: false, message: 'Missing stripe-signature header.' })
  }

  if (!Buffer.isBuffer(req.body)) {
    console.error(
      '[BILLING] webhook body was not a raw Buffer — express.raw() must parse /api/billing/webhook BEFORE the global express.json().'
    )
    return res.status(500).json({
      success: false,
      message: 'Webhook body must be raw for signature verification.',
    })
  }

  let event
  try {
    event = getStripe().webhooks.constructEvent(req.body, signature, process.env.STRIPE_WEBHOOK_SECRET)
  } catch (error) {
    console.error(`[BILLING] webhook signature verification failed: ${error?.message}`)
    return res.status(400).json({ success: false, message: 'Webhook signature verification failed.' })
  }

  console.log(`[BILLING] webhook_received eventId=${event.id} type=${event.type}`)

  // --- Event triage ----------------------------------------------------------
  // Only events with side effects go through the idempotency ledger. Unknown
  // types have no side effects — ack them immediately so Stripe stops
  // retrying (this also keeps the no-DB contract test valid).
  const HANDLED_EVENT_TYPES = new Set([
    'checkout.session.completed',
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
    'invoice.paid',
    'invoice.payment_failed',
  ])
  if (!HANDLED_EVENT_TYPES.has(event.type)) {
    console.log(`[BILLING] ignored webhook type: ${event.type}`)
    return res.json({ received: true })
  }

  // --- Idempotency claim (atomic via the unique stripeEventId index) --------
  let claim = true
  try {
    ({ claimed: claim } = await claimWebhookEvent({ stripeEventId: event.id, type: event.type }))
  } catch (error) {
    // A ledger write failure must never silently ack the event — Stripe
    // should retry once the ledger is available again.
    console.error(`[BILLING] webhook ledger write failed for ${event.id}: ${error?.message}`)
    return res.status(500).json({ success: false, message: 'Webhook ledger temporarily unavailable.' })
  }

  if (!claim) {
    const existing = await findWebhookEvent(event.id)
    if (existing?.processedAt) {
      console.log(`[BILLING] webhook_duplicate eventId=${event.id} type=${event.type} — already processed, acking`)
      return res.json({ received: true, duplicate: true })
    }
    console.warn(`[BILLING] webhook_reprocessing eventId=${event.id} type=${event.type} — previous attempt did not complete`)
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed':
        await handleCheckoutCompleted(event.data.object)
        break
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
        await handleSubscriptionChange(event.data.object)
        break
      case 'customer.subscription.deleted':
        await handleSubscriptionChange(event.data.object, { canceled: true })
        break
      case 'invoice.paid':
        await handleInvoiceEvent(event.data.object)
        break
      case 'invoice.payment_failed':
        await handleInvoiceEvent(event.data.object, { failed: true })
        break
      default:
        // Unhandled event types are acknowledged so Stripe stops retrying.
        console.log(`[BILLING] ignored webhook type: ${event.type}`)
    }
    await markWebhookEventProcessed(event.id)
    return res.json({ received: true })
  } catch (error) {
    // Transient failure — answer 5xx so Stripe retries with backoff. The
    // ledger row stays unprocessed, so the retry re-runs the handler; all
    // upserts converge, so partial application is safe.
    console.error(`[BILLING] webhook handler failed for ${event?.type}: ${error?.message}`)
    return res.status(500).json({ success: false, message: 'Webhook handler failed.' })
  }
}


/**
 * POST /api/billing/checkout (auth required)
 * Creates a hosted Stripe Checkout session for the Premium subscription and
 * returns its URL.
 */
export const createCheckoutSession = async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Authentication required.' })
    }

    const userId = resolveUserId(req)
    const entitlement = await getUserEntitlement(userId)
    // One-subscription-per-user (server-enforced, not just a disabled
    // button): refuse a second checkout while a non-canceling subscription is
    // active — the Customer Portal is the management surface.
    // NOTE: deliberately NO role in the call above — this is a BILLING
    // decision (prevent a second Stripe subscription), not an access
    // decision. Admins without a real subscription must still be able to
    // subscribe, and an admin WITH an active subscription is still blocked.
    if (entitlement?.premium && entitlement.status === 'active' && !entitlement.cancelAtPeriodEnd) {
      console.log(`[BILLING] checkout_blocked userId=${userId} reason=already_premium`)
      return res.status(409).json({
        success: false,
        error: 'ALREADY_PREMIUM',
        message: 'You already have an active Premium subscription. Manage it from the billing portal.',
      })
    }

    const session = await createStripeCheckoutSession(
      userId,
      req.user.email,
      req.body?.priceId,
      req.user.name
    )

    return res.status(200).json({
      success: true,
      message: 'Checkout session created.',
      data: { url: session.url, sessionId: session.id },
    })
  } catch (error) {
    if (error instanceof StripeConfigError) {
      return res.status(503).json({ success: false, message: error.message })
    }
    if (error?.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message })
    }
    console.error(`[BILLING] checkout session failed: ${error?.message}`)
    return res.status(500).json({ success: false, message: 'Failed to create checkout session.' })
  }
}

/**
 * GET /api/billing/entitlement (auth required)
 * The frontend's single billing read. Returns ONLY safe billing state — no
 * Stripe internal objects, payment methods, or customer/subscription ids.
 */
export const getEntitlement = async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Authentication required.' })
    }

    const userId = resolveUserId(req)
    // Effective entitlement (role-aware): admins report Premium even without
    // any Stripe subscription — `status` stays null so that distinction is
    // visible to consumers.
    const entitlement = await getUserEntitlement(userId, { role: req.user?.role })

    console.log(
      `[BILLING] entitlement_resolved userId=${userId} tier=${entitlement.tier} status=${entitlement.status ?? 'none'}`
    )

    return res.status(200).json({ success: true, data: entitlement })
  } catch (error) {
    console.error(`[BILLING] entitlement lookup failed userId=${resolveUserId(req)}: ${error?.message}`)
    return res.status(500).json({ success: false, message: 'Could not resolve subscription state.' })
  }
}

/**
 * POST /api/billing/portal (auth required)
 * Creates a Stripe Customer Portal session for the signed-in user's customer.
 * Resolves the user by Better Auth id with an email fallback.
 */
export const createPortalSession = async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Authentication required.' })
    }

    const userId = resolveUserId(req)
    let user = null
    const normalizedUserId = normalizeLegacyId(userId)
    if (normalizedUserId) {
      user = await findUserById(normalizedUserId)
    }
    if (!user && req.user.email) {
      user = await findUserByEmail(String(req.user.email).toLowerCase())
    }
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' })
    }

    const customerId = user.billing?.stripeCustomerId
    if (!customerId) {
      return res.status(400).json({
        success: false,
        message: 'No billing profile found — subscribe to Premium first.',
      })
    }

    const portal = await createStripePortalSession(customerId)

    return res.status(200).json({
      success: true,
      message: 'Portal session created.',
      data: { url: portal.url },
    })
  } catch (error) {
    if (error instanceof StripeConfigError) {
      return res.status(503).json({ success: false, message: error.message })
    }
    if (error?.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message })
    }
    console.error(`[BILLING] portal session failed: ${error?.message}`)
    return res.status(500).json({ success: false, message: 'Failed to create portal session.' })
  }
}

// Logs never carry full Stripe objects or PII — only a truncated session id.
const maskedSessionId = (sessionId) =>
  typeof sessionId === 'string' && sessionId.length > 14
    ? `${sessionId.slice(0, 12)}…`
    : String(sessionId || '')

/**
 * GET /api/billing/verify-session?session_id=cs_... (auth required)
 *
 * Post-checkout verification + reconciliation for the browser success page.
 * Stripe redirects the browser here possibly BEFORE the webhook has delivered
 * (and locally no webhook can arrive at all), so this endpoint is the page's
 * authoritative answer to "did MY payment go through":
 *
 *   1. ONLY the session_id comes from the browser — every status/payment/
 *      customer/user fact is re-read from Stripe server-side.
 *   2. Ownership is proven against the canonical links written at checkout
 *      (client_reference_id → metadata.userId → stored customer id). A
 *      session that cannot be confidently attributed to the caller is
 *      rejected without revealing anything about it.
 *   3. Completion requires Stripe's own status === 'complete' AND
 *      payment_status === 'paid' — a redirect alone proves nothing.
 *   4. When paid, the SAME idempotent syncSubscriptionFromStripe() the
 *      webhook uses reconciles Subscription + User.billing, then the
 *      existing entitlement service answers the tier question. Webhook and
 *      verification therefore converge to identical database state.
 *
 * No CheckoutSession model is persisted — the existing Subscription +
 * WebhookEvent architecture stays the only source of truth.
 */
export const verifyCheckoutSession = async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Authentication required.' })
    }

    // --- 1. Input: only the session id is client-supplied ------------------
    const raw = req.query?.session_id
    const sessionId = (Array.isArray(raw) ? String(raw[0] ?? '') : String(raw ?? '')).trim()
    if (!sessionId || !sessionId.startsWith('cs_') || sessionId.length < 8 || sessionId.length > 512) {
      return res.status(400).json({
        success: false,
        message: 'A valid Stripe checkout session id is required (?session_id=cs_...).',
      })
    }

    const userId = resolveUserId(req)

    // --- 2. Server-side retrieval (the browser never calls Stripe) ---------
    let session
    try {
      session = await retrieveCheckoutSession(sessionId)
    } catch (error) {
      if (error instanceof StripeConfigError) {
        return res.status(503).json({ success: false, message: error.message })
      }
      if (error?.statusCode === 404 || error?.code === 'resource_missing') {
        // Uniform "not found": a fabricated id is indistinguishable from a
        // real one, so nothing about other users' sessions can be probed.
        console.log(`[BILLING] verify_session unknown sessionId=${maskedSessionId(sessionId)}`)
        return res.status(404).json({ success: false, message: 'Checkout session not found.' })
      }
      console.error(
        `[BILLING] verify_session Stripe lookup failed sessionId=${maskedSessionId(sessionId)}: ${error?.message}`
      )
      return res.status(502).json({
        success: false,
        message: 'Could not verify the checkout session with Stripe.',
      })
    }

    // --- 3. Ownership (security-critical) ----------------------------------
    // Preference order matches checkout: client_reference_id (canonical),
    // then metadata.userId, then the stored Stripe customer link.
    const sessionUserId =
      asId(session.client_reference_id) || asId(session.metadata?.userId) || null
    const sessionCustomerId = asId(session.customer)

    let owned = false
    if (sessionUserId) {
      owned = isValidId(sessionUserId) && sessionUserId === userId
    } else if (sessionCustomerId) {
      // No embedded reference (e.g. portal-created checkout) — fall back to
      // the customer id cached on the user document at first checkout.
      const user = await findUserById(userId)
      owned = Boolean(
        user?.billing?.stripeCustomerId && user.billing.stripeCustomerId === sessionCustomerId
      )
    }
    if (!owned) {
      console.warn(
        `[BILLING] verify_session rejected sessionId=${maskedSessionId(sessionId)} userId=${userId} reason=ownership`
      )
      return res.status(403).json({
        success: false,
        message: 'This checkout session does not belong to your account.',
      })
    }

    // --- 4. Completion + payment status — Stripe is the only authority -----
    const complete = session.status === 'complete'
    const paymentStatus = typeof session.payment_status === 'string' ? session.payment_status : null

    // --- 5. Reconcile through the existing webhook path --------------------
    if (complete && paymentStatus === 'paid' && session.subscription) {
      let subscription = null
      try {
        subscription = await retrieveSubscription(session.subscription)
      } catch (error) {
        console.warn(
          `[BILLING] verify_session could not retrieve subscription ${session.subscription}: ${error?.message}`
        )
      }
      // Same idempotent upserts the webhook runs — replaying either path (or
      // both, in any order) converges to the identical Subscription/User.
      await syncSubscriptionFromStripe({
        userId,
        customerId: sessionCustomerId,
        subscription: subscription || { id: session.subscription, status: 'active' },
      })
    }

    // --- 6. Entitlement from the single authority (role-aware: admins are
    //        effectively Premium even with no subscription behind them) ------
    const entitlement = await getUserEntitlement(userId, { role: req.user?.role })

    console.log(
      `[BILLING] verify_session userId=${userId} sessionId=${maskedSessionId(sessionId)} complete=${complete} paymentStatus=${paymentStatus ?? 'none'} tier=${entitlement.tier}`
    )

    return res.status(200).json({
      success: true,
      data: {
        complete,
        paymentStatus,
        entitlement,
      },
    })
  } catch (error) {
    console.error(`[BILLING] verify_session failed userId=${resolveUserId(req)}: ${error?.message}`)
    return res.status(500).json({ success: false, message: 'Could not verify the checkout session.' })
  }
}

export default {
  handleStripeWebhook,
  createCheckoutSession,
  createPortalSession,
  getEntitlement,
  verifyCheckoutSession,
}

