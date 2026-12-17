// Billing API integration test (Phase 3 â€” Milestone 4).
//
// Phase A (no DB required): webhook endpoint contract â€” missing/garbage
//   signatures are rejected (400), signed-but-unhandled events are acked
//   (200), and the auth-gated endpoints fail closed without a session.
// Phase B (skipped when PostgreSQL is unreachable): REAL signed Stripe events
//   (signed locally via generateTestHeaderString â€” no Stripe network needed
//   for constructEvent) drive the User.billing state machine end-to-end:
//   checkout unlocks Premium, subscription updates sync status/period end,
//   canceled/unpaid/deleted downgrade to Free.
//
// STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET are injected as test dummies
// BEFORE importing the app â€” constructEvent is local crypto, and the one
// network call (retrieveSubscription) is designed to fail gracefully.
//
// Standalone script like the other src/tests/*.test.mjs: exit 0 = pass.

import fs from 'node:fs'

// --- env injection MUST happen before app.js / config imports ---------------
process.env.STRIPE_SECRET_KEY = 'sk_test_VECTOR_local_dummy'
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_VECTOR_local_test_secret'

const lines = []
const log = (...args) => {
  const line = args.join(' ')
  lines.push(line)
  console.log(line)
}
const assert = (condition, message) => {
  if (!condition) throw new Error('ASSERTION FAILED: ' + message)
  log('  ok â€”', message)
}

const { default: request } = await import('supertest')
const { default: app } = await import('../app.js')
const Stripe = (await import('stripe')).default
const { createTestUser, deleteUsersByIds, findUserById } = await import('./helpers/postgresUsers.mjs')
const { countSubscriptions, deleteSubscriptions } = await import('../repositories/subscriptionRepository.js')
const { deleteWebhookEvents } = await import('../repositories/webhookEventRepository.js')
const { assertMarkerClean } = await import('./helpers/assertMarkerClean.mjs')

const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET
const stripe = new Stripe('sk_test_VECTOR_local_dummy')

const signAndSend = async (event) => {
  const payload = JSON.stringify(event)
  const signature = await stripe.webhooks.generateTestHeaderString({
    payload,
    secret: WEBHOOK_SECRET,
  })
  return request(app)
    .post('/api/billing/webhook')
    .set('Content-Type', 'application/json')
    .set('stripe-signature', signature)
    .send(payload)
}

const runPhaseA = async () => {
  log('\n--- Phase A: webhook contract (no DB) ---')

  let res = await request(app).post('/api/billing/webhook').set('Content-Type', 'application/json').send({})
  assert(res.status === 400 && res.body.success === false, 'missing stripe-signature header â†’ 400')

  res = await request(app)
    .post('/api/billing/webhook')
    .set('Content-Type', 'application/json')
    .set('stripe-signature', 't=1,v1=deadbeef')
    .send({ type: 'checkout.session.completed' })
  assert(res.status === 400 && res.body.success === false, 'garbage signature â†’ 400')

  // Signed event of an unhandled type must be acked so Stripe stops retrying.
  // (invoice.paid is HANDLED as of the Subscription/WebhookEvent upgrade â€”
  // its ledger claim requires the DB, so it moves to Phase B coverage.
  // charge.succeeded stays unhandled and must still be acked without one.)
  res = await signAndSend({
    id: 'evt_unhandled',
    object: 'event',
    type: 'charge.succeeded',
    data: { object: { id: 'ch_1' } },
  })
  assert(res.status === 200 && res.body.received === true, 'signed unhandled event â†’ 200 acked')

  // Auth-gated billing endpoints must fail closed without a session.
  res = await request(app).post('/api/billing/checkout').send({})
  assert(res.status >= 400 && res.body.success === false, 'checkout without session â†’ rejected')

  res = await request(app).post('/api/billing/portal').send({})
  assert(res.status >= 400 && res.body.success === false, 'portal without session â†’ rejected')

  log('Phase A passed')
}

const waitFor = async (fn, timeoutMs = 15000, label = 'condition') => {
  const deadline = Date.now() + timeoutMs
  let value = await fn()
  while (!value && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150))
    value = await fn()
  }
  if (!value) throw new Error(`timed out waiting for ${label}`)
  return value
}

const runPhaseB = async () => {
  log('\n--- Phase B: signed webhook â†’ User.billing state machine (DB required) ---')

  // Hoisted for the finally-block cleanup (independent of where the try fails).
  const runId = Date.now().toString(36)
  const marker = `pgtest-billing-${runId}`
  const user = await createTestUser({ email: `${marker}@VECTOR.test`, name: marker })
  const customerId = `${marker}-cus`
  const subscriptionId = `${marker}-sub`
  const evtId = (name) => `${marker}-evt-${name}`

  try {
    const userId = user._id.toString()
    // Run-scoped Stripe identifiers: the WebhookEvent idempotency ledger keys
    // on stripeEventId, so every rerun of this suite must use fresh ids â€”
    // duplicate delivery of the SAME event id is by design acked without
    // reprocessing (asserted below).
    const nowSec = Math.floor(Date.now() / 1000)
    const periodEndSec = nowSec + 30 * 24 * 60 * 60

    // Auth gate: with the DB connected, requireAuth resolves no session â†’ 401.
    let res = await request(app).post('/api/billing/checkout').send({})
    assert(res.status === 401 && res.body.success === false, 'checkout without session â†’ 401')
    res = await request(app).post('/api/billing/portal').send({})
    assert(res.status === 401 && res.body.success === false, 'portal without session â†’ 401')

    // --- checkout.session.completed: unlock Premium ---
    res = await signAndSend({
      id: evtId('checkout'),
      object: 'event',
      api_version: '2024-06-20',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_1',
          object: 'checkout.session',
          client_reference_id: userId,
          customer: customerId,
          subscription: subscriptionId,
          metadata: { userId },
        },
      },
    })
    assert(res.status === 200 && res.body.received === true, 'checkout.session.completed â†’ 200 acked')
    const unlocked = await waitFor(
      async () => {
        const doc = await findUserById(user._id)
        return doc?.billing?.tier === 'premium' && doc.billing.stripeCustomerId === customerId ? doc : null
      },
      15000,
      'checkout unlock'
    )
    log('  ok â€” user upgraded')
    assert(unlocked.billing.stripeSubscriptionId === subscriptionId, 'stripeSubscriptionId linked')
    assert(unlocked.billing.subscriptionStatus === 'active', 'subscriptionStatus = active (fallback when Stripe retrieve is unavailable)')

    // --- duplicate delivery of the SAME event id â†’ acked, no double-apply ---
    res = await signAndSend({
      id: evtId('checkout'),
      object: 'event',
      api_version: '2024-06-20',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_1',
          object: 'checkout.session',
          client_reference_id: userId,
          customer: customerId,
          subscription: subscriptionId,
          metadata: { userId },
        },
      },
    })
    assert(
      res.status === 200 && res.body.received === true && res.body.duplicate === true,
      'duplicate checkout event â†’ 200 acked as duplicate'
    )
    const subCount = await countSubscriptions({ stripeSubscriptionId: subscriptionId })
    assert(subCount === 1, 'duplicate delivery did not create a second Subscription row')
    log('  ok â€” duplicate delivery is idempotent')


    // --- customer.subscription.updated: past_due keeps Premium + period end ---
    res = await signAndSend({
      id: evtId('sub_update_1'),
      object: 'event',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: subscriptionId,
          object: 'subscription',
          customer: customerId,
          status: 'past_due',
          current_period_end: periodEndSec,
          metadata: { userId },
        },
      },
    })
    assert(res.status === 200, 'subscription.updated (past_due) â†’ 200 acked')
    const pastDue = await waitFor(
      async () => {
        const doc = await findUserById(user._id)
        return doc?.billing?.subscriptionStatus === 'past_due' ? doc : null
      },
      15000,
      'past_due sync'
    )
    log('  ok â€” status synced')
    assert(pastDue.billing.tier === 'premium', 'past_due keeps Premium (grace period)')
    assert(
      pastDue.billing.currentPeriodEnd && Math.abs(pastDue.billing.currentPeriodEnd.getTime() - periodEndSec * 1000) < 2000,
      'currentPeriodEnd hydrated from the subscription payload'
    )

    // --- customer.subscription.updated: canceled downgrades to Free ---
    res = await signAndSend({
      id: evtId('sub_update_2'),
      object: 'event',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: subscriptionId,
          object: 'subscription',
          customer: customerId,
          status: 'canceled',
          current_period_end: periodEndSec,
          metadata: { userId },
        },
      },
    })
    assert(res.status === 200, 'subscription.updated (canceled) â†’ 200 acked')
    const canceled = await waitFor(
      async () => {
        const doc = await findUserById(user._id)
        return doc?.billing?.tier === 'free' ? doc : null
      },
      15000,
      'canceled downgrade'
    )
    log('  ok â€” downgrade applied')
    assert(canceled.billing.subscriptionStatus === 'canceled', 'subscriptionStatus = canceled')


    // --- reactivation: active status upgrades back to Premium ---
    res = await signAndSend({
      id: evtId('sub_update_3'),
      object: 'event',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: subscriptionId,
          object: 'subscription',
          customer: customerId,
          status: 'active',
          current_period_end: periodEndSec,
          metadata: { userId },
        },
      },
    })
    assert(res.status === 200, 'subscription.updated (active) â†’ 200 acked')
    await waitFor(
      async () => {
        const doc = await findUserById(user._id)
        return doc?.billing?.tier === 'premium' ? doc : null
      },
      15000,
      'reactivation'
    )
    log('  ok â€” reactivated to Premium')

    // --- customer.subscription.deleted â†’ Free ---
    res = await signAndSend({
      id: evtId('sub_delete'),
      object: 'event',
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: subscriptionId,
          object: 'subscription',
          customer: customerId,
          status: 'canceled',
          metadata: { userId },
        },
      },
    })
    assert(res.status === 200, 'subscription.deleted â†’ 200 acked')
    const deleted = await waitFor(
      async () => {
        const doc = await findUserById(user._id)
        return doc?.billing?.tier === 'free' && doc.billing.subscriptionStatus === 'canceled' ? doc : null
      },
      15000,
      'deletion downgrade'
    )
    log('  ok â€” deleted subscription downgraded to Free')
    assert(deleted.billing.tier === 'free', 'tier = free after deletion')

    // --- unlinked subscription event must be acked without crashing ---
    res = await signAndSend({
      id: evtId('sub_unlinked'),
      object: 'event',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: `sub_unknown_${runId}`,
          object: 'subscription',
          customer: `cus_unknown_${runId}`,
          status: 'active',
        },
      },
    })
    assert(res.status === 200 && res.body.received === true, 'unlinked subscription event â†’ 200 acked (no retry storm)')

    log('Phase B passed')
  } finally {
    // Full cleanup: user + canonical Subscription + this run's ledger rows.
    await deleteSubscriptions({ stripeSubscriptionId: subscriptionId })
    await deleteWebhookEvents(['checkout', 'sub_update_1', 'sub_update_2', 'sub_update_3', 'sub_delete', 'sub_unlinked'].map(evtId))
    await deleteUsersByIds([user._id])
    await assertMarkerClean(marker)
  }
}


const run = async () => {
  await runPhaseA()

  await runPhaseB()

  log('\nAll billing tests passed')
}

try {
  await run()
} catch (error) {
  log('TEST FAILURE:', error.stack || error.message)
  process.exitCode = 1
} finally {
  fs.writeFileSync(new URL('./billing-test-report.txt', import.meta.url), lines.join('\n') + '\n')
}


