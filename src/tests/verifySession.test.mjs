// Verify-session endpoint integration test (post-checkout flow).
//
// Phase A (no DB required): the auth-gated endpoint fails closed without a
//   session wired (status >= 400), for both a missing and a present
//   session_id.
// Phase B (skipped when PostgreSQL is unreachable): with a REAL Better Auth
//   session row seeded directly into the PostgreSQL `session` table (PG adapter
//   shape: legacy 24-hex ids, raw token cookie) and Stripe's Checkout/Subscription
//   retrieves stubbed on the cached service client, the full security +
//   reconciliation matrix is exercised end-to-end:
//   unauthenticated â†’ 401, missing/malformed id â†’ 400, unknown id â†’ 404,
//   foreign session â†’ 403 (and no state change), open session â†’ pending
//   shape, complete-but-unpaid â†’ no Premium, owned paid session â†’
//   syncSubscriptionFromStripe reconciliation â†’ Premium, repeated calls â†’
//   idempotent, and a signed checkout.session.completed webhook for the SAME
//   session converges to the identical single Subscription row.
//
// STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET are injected as test dummies
// BEFORE importing the app (same mechanism as billingApi.test.mjs). No real
// Stripe credentials or network traffic are needed.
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
const { query } = await import('../config/pg.js')
const { generateId } = await import('../utils/id.js')
const { countSubscriptions, findSubscriptionByStripeId, deleteSubscriptions } = await import('../repositories/subscriptionRepository.js')
const { deleteWebhookEvents } = await import('../repositories/webhookEventRepository.js')
const { assertMarkerClean } = await import('./helpers/assertMarkerClean.mjs')
const { getStripe } = await import('../services/billing/stripeService.js')

// --- Stripe stubs on the SAME cached client the controller uses -------------
// getStripe() is a lazy singleton keyed on STRIPE_SECRET_KEY, so patching the
// instance's retrieve methods intercepts every controller call without any
// real Stripe network traffic.
const stripe = getStripe()
const sessionFixtures = new Map()
const subscriptionFixtures = new Map()

stripe.checkout.sessions.retrieve = async (sessionId) => {
  if (sessionFixtures.has(sessionId)) return structuredClone(sessionFixtures.get(sessionId))
  const error = new Error(`No such checkout.session: '${sessionId}'`)
  error.statusCode = 404
  error.code = 'resource_missing'
  throw error
}
stripe.subscriptions.retrieve = async (subscriptionId) => {
  if (subscriptionFixtures.has(subscriptionId)) {
    return structuredClone(subscriptionFixtures.get(subscriptionId))
  }
  const error = new Error(`No such subscription: '${subscriptionId}'`)
  error.statusCode = 404
  error.code = 'resource_missing'
  throw error
}

const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET
const stripeSigner = new Stripe('sk_test_VECTOR_local_dummy')

const signAndSend = async (event) => {
  const payload = JSON.stringify(event)
  const signature = await stripeSigner.webhooks.generateTestHeaderString({
    payload,
    secret: WEBHOOK_SECRET,
  })
  return request(app)
    .post('/api/billing/webhook')
    .set('Content-Type', 'application/json')
    .set('stripe-signature', signature)
    .send(payload)
}

// Auth seeding: users are created email-verified with a credential account
// row (password hashed by better-auth's own crypto), so the REAL sign-in
// endpoint mints a valid signed session cookie â€” no cookie-format reverse
// engineering and no email round trip required.
const { hashPassword } = await import('better-auth/crypto')
const TEST_PASSWORD = 'verify-session-test-password'
const testPasswordHash = await hashPassword(TEST_PASSWORD)

const insertCredentialAccount = async (user) => {
  const now = new Date()
  await query(
    'INSERT INTO "account" (id, "userId", "providerId", "accountId", password, "createdAt", "updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [generateId(), user._id.toString(), 'credential', user._id.toString(), testPasswordHash, now, now],
  )
}

const seedSessionCookie = async (user) => {
  const res = await request(app)
    .post('/api/auth/sign-in/email')
    .set('Content-Type', 'application/json')
    .send({ email: user.email, password: TEST_PASSWORD })
  if (res.status !== 200) {
    throw new Error(`test sign-in failed for ${user.email} (status ${res.status})`)
  }
  const setCookies = res.headers['set-cookie'] || []
  return setCookies.map((c) => c.split(';')[0]).join('; ')
}

const runPhaseA = async () => {
  log('\n--- Phase A: verify-session contract (no DB) ---')
  let res = await request(app).get('/api/billing/verify-session?session_id=cs_test_x')
  assert(res.status >= 400 && res.body.success === false, 'verify-session without auth â†’ rejected')
  res = await request(app).get('/api/billing/verify-session')
  assert(
    res.status >= 400 && res.body.success === false,
    'verify-session without auth or session_id â†’ rejected'
  )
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
  log('\n--- Phase B: verify-session security + reconciliation (DB required) ---')

  const runId = Date.now().toString(36)
  const marker = `pgtest-verify-${runId}`
  const userA = await createTestUser({
    email: `${marker}-a@VECTOR.test`,
    name: `${marker} Verify User A`,
    emailVerified: true,
  })
  const userB = await createTestUser({
    email: `${marker}-b@VECTOR.test`,
    name: `${marker} Verify User B`,
    emailVerified: true,
  })
  await insertCredentialAccount(userA)
  await insertCredentialAccount(userB)
  const userAId = userA._id.toString()
  const userBId = userB._id.toString()
  const customerId = `${marker}-cus`
  const subscriptionId = `${marker}-sub`
  const foreignSubscriptionId = `${marker}-sub-other`
  const priceId = `${marker}-price`
  const nowSec = Math.floor(Date.now() / 1000)
  const periodEndSec = nowSec + 30 * 24 * 60 * 60

  subscriptionFixtures.set(subscriptionId, {
    id: subscriptionId,
    object: 'subscription',
    customer: customerId,
    status: 'active',
    current_period_start: nowSec,
    current_period_end: periodEndSec,
    cancel_at_period_end: false,
    metadata: { userId: userAId },
    items: { data: [{ price: { id: priceId } }] },
  })

  const ownSessionId = `cs_test_verify_own_${runId}`
  sessionFixtures.set(ownSessionId, {
    id: ownSessionId,
    object: 'checkout.session',
    mode: 'subscription',
    status: 'complete',
    payment_status: 'paid',
    client_reference_id: userAId,
    metadata: { userId: userAId },
    customer: customerId,
    subscription: subscriptionId,
  })
  const foreignSessionId = `cs_test_verify_foreign_${runId}`
  sessionFixtures.set(foreignSessionId, {
    id: foreignSessionId,
    object: 'checkout.session',
    mode: 'subscription',
    status: 'complete',
    payment_status: 'paid',
    client_reference_id: userBId,
    metadata: { userId: userBId },
    customer: `cus_verify_other_${runId}`,
    subscription: foreignSubscriptionId,
  })
  const openSessionId = `cs_test_verify_open_${runId}`
  sessionFixtures.set(openSessionId, {
    id: openSessionId,
    object: 'checkout.session',
    mode: 'subscription',
    status: 'open',
    payment_status: 'unpaid',
    client_reference_id: userAId,
    metadata: { userId: userAId },
    customer: customerId,
    subscription: subscriptionId,
  })
  const unpaidSessionId = `cs_test_verify_unpaid_${runId}`
  sessionFixtures.set(unpaidSessionId, {
    id: unpaidSessionId,
    object: 'checkout.session',
    mode: 'subscription',
    status: 'complete',
    payment_status: 'unpaid',
    client_reference_id: userAId,
    metadata: { userId: userAId },
    customer: customerId,
    subscription: subscriptionId,
  })

  const cookieA = await seedSessionCookie(userA)

  try {
    // --- auth gate (with DB wired, requireAuth resolves no session) ---
    let res = await request(app).get(`/api/billing/verify-session?session_id=${ownSessionId}`)
    assert(res.status === 401 && res.body.success === false, 'verify-session without session â†’ 401')

    // --- input validation ---
    res = await request(app).get('/api/billing/verify-session').set('Cookie', cookieA)
    assert(res.status === 400 && res.body.success === false, 'missing session_id â†’ 400')
    res = await request(app)
      .get('/api/billing/verify-session?session_id=not-a-stripe-id')
      .set('Cookie', cookieA)
    assert(res.status === 400 && res.body.success === false, 'malformed session_id â†’ 400')

    // --- unknown / fabricated session id ---
    res = await request(app)
      .get('/api/billing/verify-session?session_id=cs_test_does_not_exist_000')
      .set('Cookie', cookieA)
    assert(res.status === 404 && res.body.success === false, 'fake session id â†’ 404')

    // --- foreign ownership: paid session of another user must be rejected ---
    res = await request(app)
      .get(`/api/billing/verify-session?session_id=${foreignSessionId}`)
      .set('Cookie', cookieA)
    assert(res.status === 403 && res.body.success === false, "another user's paid session â†’ 403")
    const bCount = await countSubscriptions({ userId: userBId })
    assert(bCount === 0, 'foreign verification created no Subscription for user B')

    // --- incomplete (open) session: owned but not completed ---
    res = await request(app)
      .get(`/api/billing/verify-session?session_id=${openSessionId}`)
      .set('Cookie', cookieA)
    assert(
      res.status === 200 && res.body.success === true && res.body.data.complete === false,
      'open session â†’ 200 complete:false (pending shape)'
    )
    assert(
      res.body.data.entitlement && res.body.data.entitlement.premium === false,
      'open session does not unlock Premium'
    )
    let subCount = await countSubscriptions({ stripeSubscriptionId: subscriptionId })
    assert(subCount === 0, 'open session did not reconcile a Subscription')

    // --- complete but NOT paid ---
    res = await request(app)
      .get(`/api/billing/verify-session?session_id=${unpaidSessionId}`)
      .set('Cookie', cookieA)
    assert(
      res.status === 200 &&
        res.body.data.complete === true &&
        res.body.data.paymentStatus === 'unpaid',
      'complete+unpaid session â†’ reported truthfully'
    )
    assert(res.body.data.entitlement.premium === false, 'unpaid session does not unlock Premium')
    subCount = await countSubscriptions({ stripeSubscriptionId: subscriptionId })
    assert(subCount === 0, 'unpaid session did not reconcile a Subscription')

    // --- successful owned session â†’ reconciliation â†’ Premium ---
    res = await request(app)
      .get(`/api/billing/verify-session?session_id=${ownSessionId}`)
      .set('Cookie', cookieA)
    assert(
      res.status === 200 && res.body.data.complete === true && res.body.data.paymentStatus === 'paid',
      'owned paid session â†’ verified'
    )
    assert(
      res.body.data.entitlement.premium === true && res.body.data.entitlement.tier === 'premium',
      'reconciliation unlocks Premium via the entitlement service'
    )
    assert(
      res.body.data.entitlement.status === 'active',
      'entitlement status hydrated from the Stripe subscription'
    )
    assert(
      res.body.data.entitlement.currentPeriodEnd != null,
      'currentPeriodEnd hydrated from the Stripe subscription'
    )
    const subDoc = await findSubscriptionByStripeId(subscriptionId)
    assert(
      subDoc && subDoc.userId === userAId && subDoc.status === 'active',
      'Subscription reconciled with the Stripe snapshot'
    )
    const syncedUser = await findUserById(userA._id)
    assert(
      syncedUser.billing.tier === 'premium' && syncedUser.billing.stripeCustomerId === customerId,
      'User.billing projection synced'
    )

    // --- idempotent repeated verification ---
    res = await request(app)
      .get(`/api/billing/verify-session?session_id=${ownSessionId}`)
      .set('Cookie', cookieA)
    assert(
      res.status === 200 && res.body.data.entitlement.premium === true,
      'repeated verification â†’ still Premium'
    )
    subCount = await countSubscriptions({ stripeSubscriptionId: subscriptionId })
    assert(subCount === 1, 'repeated verification did not duplicate the Subscription row')

    // --- webhook convergence: signed checkout.session.completed, SAME session ---
    res = await signAndSend({
      id: `${marker}-evt-converge`,
      object: 'event',
      api_version: '2024-06-20',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: ownSessionId,
          object: 'checkout.session',
          client_reference_id: userAId,
          customer: customerId,
          subscription: subscriptionId,
          metadata: { userId: userAId },
        },
      },
    })
    assert(res.status === 200 && res.body.received === true, 'webhook for the same checkout â†’ 200 acked')
    subCount = await countSubscriptions({ stripeSubscriptionId: subscriptionId })
    assert(subCount === 1, 'webhook + verification converge to a single Subscription row')
    const convergedUser = await waitFor(
      async () => {
        const doc = await findUserById(userA._id)
        return doc?.billing?.tier === 'premium' ? doc : null
      },
      15000,
      'post-webhook premium state'
    )
    assert(
      convergedUser.billing.subscriptionStatus === 'active',
      'webhook + verification produce the same Premium state'
    )

    log('Phase B passed')
  } finally {
    // Full cleanup: users, credential accounts, sessions, canonical
    // Subscription rows, and this run's ledger entries.
    await Promise.all([subscriptionId, foreignSubscriptionId].map((stripeSubscriptionId) => deleteSubscriptions({ stripeSubscriptionId })))
    await deleteWebhookEvents([`${marker}-evt-converge`])
    await deleteUsersByIds([userA._id, userB._id])
    await assertMarkerClean(marker)
  }
}

const run = async () => {
  await runPhaseA()

  await runPhaseB()

  log('\nAll verify-session tests passed')
}

try {
  await run()
} catch (error) {
  log('TEST FAILURE:', error.stack || error.message)
  process.exitCode = 1
} finally {
  fs.writeFileSync(
    new URL('./verify-session-test-report.txt', import.meta.url),
    lines.join('\n') + '\n'
  )
}

