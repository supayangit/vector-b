// Subscription lifecycle + entitlement integration test (billing upgrade).
//
// Exercises the FULL billing stack against the REAL app (routes + controller +
// subscriptionService + entitlementService + Subscription/WebhookEvent models):
//   Phase A (no DB): auth gates + webhook contract edge cases.
//   Phase B (DB):    a signed-webhook subscription lifecycle â€” checkout unlock,
//                    idempotent duplicate, cancel-at-period-end, every status
//                    transition, stale-period guard, invoice.payment_failed
//                    graceful ack, deletion â€” plus the requirePremium middleware
//                    unit checks and Subscription model/index validation.
//
// Signed events via generateTestHeaderString (local crypto â€” no Stripe network).
// retrieveSubscription calls with the dummy key fail gracefully by design.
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
const assertThrows = async (fn, message) => {
  try {
    await fn()
  } catch {
    log('  ok â€”', message)
    return
  }
  throw new Error('ASSERTION FAILED (expected throw): ' + message)
}

const { default: request } = await import('supertest')
const { default: app } = await import('../app.js')
const Stripe = (await import('stripe')).default
const { createTestUser, deleteUsersByIds, mergeUserBilling } = await import('./helpers/postgresUsers.mjs')
const { countSubscriptions, findSubscriptionByStripeId, createSubscription, deleteSubscriptions } = await import('../repositories/subscriptionRepository.js')
const { findWebhookEvent, deleteWebhookEvents } = await import('../repositories/webhookEventRepository.js')
const { assertMarkerClean } = await import('./helpers/assertMarkerClean.mjs')
const { getUserEntitlement, deriveEntitlement, FREE_ENTITLEMENT } = await import(
  '../services/billing/entitlementService.js'
)
const { requirePremium } = await import('../middlewares/requirePremium.js')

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

const runPhaseA = async () => {
  log('\n--- Phase A: contract (no DB) ---')

  let res = await request(app).get('/api/billing/entitlement')
  assert(
    res.status >= 400 && res.body.success === false,
    'entitlement without session â†’ rejected (401 with DB wired, 500 while requireAuth cannot resolve sessions)'
  )

  res = await request(app).post('/api/billing/webhook').set('Content-Type', 'application/json').send({ type: 'checkout.session.completed' })
  assert(res.status === 400 && res.body.success === false, 'webhook without signature â†’ 400')

  res = await request(app)
    .post('/api/billing/webhook')
    .set('Content-Type', 'application/json')
    .set('stripe-signature', 'not-a-signature')
    .send({ type: 'checkout.session.completed' })
  assert(res.status === 400 && res.body.success === false, 'malformed signature â†’ 400')

  res = await request(app)
    .post('/api/billing/webhook')
    .set('Content-Type', 'application/json')
    .set('stripe-signature', 't=1,v1=deadbeef')
    .send('{"type": "checkout.session.completed"') // truncated JSON
  assert(res.status === 400 && res.body.success === false, 'malformed event body â†’ 400')

  log('Phase A passed')
}

// Pure entitlement-policy matrix (no DB).
const runEntitlementPolicy = async () => {
  log('\n--- Entitlement policy (pure) ---')

  assert(deriveEntitlement({ status: null }).premium === false, 'null status â†’ free')
  assert(deriveEntitlement({ status: 'active' }).premium === true, 'active â†’ premium')
  assert(deriveEntitlement({ status: 'trialing' }).premium === true, 'trialing â†’ premium')
  assert(deriveEntitlement({ status: 'past_due' }).premium === true, 'past_due â†’ premium (grace policy)')
  assert(deriveEntitlement({ status: 'canceled' }).premium === false, 'canceled â†’ free')
  assert(deriveEntitlement({ status: 'unpaid' }).premium === false, 'unpaid â†’ free')
  assert(deriveEntitlement({ status: 'incomplete' }).premium === false, 'incomplete â†’ free')
  assert(deriveEntitlement({ status: 'incomplete_expired' }).premium === false, 'incomplete_expired â†’ free')
  assert(deriveEntitlement({ status: 'paused' }).premium === false, 'paused â†’ free')

  const stale = new Date(Date.now() - 48 * 60 * 60 * 1000)
  assert(
    deriveEntitlement({ status: 'active', currentPeriodEnd: stale }).premium === false,
    'active + periodEnd 48h past â†’ free (stale webhook guard)'
  )
  const fresh = new Date(Date.now() + 24 * 60 * 60 * 1000)
  assert(
    deriveEntitlement({ status: 'active', currentPeriodEnd: fresh, cancelAtPeriodEnd: true }).premium === true,
    'active + cancelAtPeriodEnd (period in future) â†’ premium (access until period end)'
  )
  assert(deriveEntitlement({ status: 'past_due', currentPeriodEnd: stale }).premium === true, 'past_due exempt from stale guard')
  assert(FREE_ENTITLEMENT.tier === 'free', 'FREE_ENTITLEMENT shape')
  log('Entitlement policy passed')
}

const runPhaseB = async () => {
  log('\n--- Phase B: signed-webhook subscription lifecycle (DB required) ---')

  // Hoisted for the finally-block cleanup (independent of where the try fails).
  const runId = Date.now().toString(36)
  const marker = `pgtest-lifecycle-${runId}`
  const user = await createTestUser({ email: `${marker}@VECTOR.test`, name: marker })
  const subscriptionId = `${marker}-sub`

  try {
    const userId = user._id.toString()
    const customerId = `${marker}-cus`
    const priceId = `${marker}-price`
    const evtId = (name) => `${marker}-evt-${name}`
    const nowSec = Math.floor(Date.now() / 1000)
    const periodEndSec = nowSec + 30 * 24 * 60 * 60
    const periodStartSec = nowSec - 24 * 60 * 60

    const subscriptionObject = (status, extras = {}) => ({
      id: subscriptionId,
      object: 'subscription',
      customer: customerId,
      status,
      current_period_start: periodStartSec,
      current_period_end: periodEndSec,
      cancel_at_period_end: false,
      metadata: { userId },
      items: { data: [{ id: `si_${runId}`, object: 'subscription_item', price: { id: priceId, object: 'price' } }] },
      ...extras,
    })

    // --- initial state: free (no subscription) + clean auth gate ---
    let res = await request(app).get('/api/billing/entitlement')
    assert(res.status === 401 && res.body.success === false, 'entitlement without session â†’ 401 (DB wired)')
    res = await request(app).post('/api/billing/checkout').send({})
    assert(res.status === 401 && res.body.success === false, 'checkout without session â†’ 401')
    res = await request(app).post('/api/billing/portal').send({})
    assert(res.status === 401 && res.body.success === false, 'portal without session â†’ 401')

    let ent = await getUserEntitlement(userId)
    assert(ent.tier === 'free' && ent.premium === false, 'no subscription â†’ free')

    // --- checkout.session.completed â†’ Subscription + projection + ledger ---
    res = await signAndSend({
      id: evtId('checkout'),
      object: 'event',
      api_version: '2024-06-20',
      type: 'checkout.session.completed',
      data: {
        object: {
      id: `${marker}-checkout`,
          object: 'checkout.session',
          client_reference_id: userId,
          customer: customerId,
          subscription: subscriptionId,
          metadata: { userId },
        },
      },
    })
    assert(res.status === 200 && res.body.received === true, 'checkout.session.completed â†’ 200 acked')

    const subDoc = await waitFor(async () => findSubscriptionByStripeId(subscriptionId), 15000, 'Subscription created')
    assert(subDoc.userId === userId, 'Subscription.userId set')
    assert(subDoc.status === 'active', 'Subscription.status = active (retrieve fallback)')
    assert(subDoc.plan === 'premium', 'Subscription.plan = premium')
    assert(subDoc.stripePriceId === null, 'Subscription.stripePriceId null on checkout stub (no items in fallback snapshot)')
    assert(subDoc.cancelAtPeriodEnd === false, 'Subscription.cancelAtPeriodEnd = false')
    assert(subDoc.currentPeriodEnd === null, 'Subscription.currentPeriodEnd null on checkout stub (no period fields in fallback snapshot)')
    const ledgerRow = await findWebhookEvent(evtId('checkout'))
    assert(ledgerRow && ledgerRow.processedAt instanceof Date, 'WebhookEvent ledger row marked processed')

    ent = await getUserEntitlement(userId)
    assert(ent.tier === 'premium' && ent.premium === true && ent.status === 'active', 'entitlement â†’ premium after checkout')
    log('  ok â€” checkout unlock (Subscription + entitlement + ledger)')

    // --- duplicate delivery of the same event id ---
    res = await signAndSend({
      id: evtId('checkout'),
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
        id: `${marker}-checkout`,
          object: 'checkout.session',
          client_reference_id: userId,
          customer: customerId,
          subscription: subscriptionId,
          metadata: { userId },
        },
      },
    })
    assert(res.status === 200 && res.body.duplicate === true, 'duplicate event â†’ 200 {duplicate: true}')
    assert((await countSubscriptions({ stripeSubscriptionId: subscriptionId })) === 1, 'duplicate did not duplicate the Subscription row')
    log('  ok â€” duplicate delivery idempotent')

    // --- customer.subscription.created (same subscription) â†’ converges ---
    res = await signAndSend({ id: evtId('sub_created'), object: 'event', type: 'customer.subscription.created', data: { object: subscriptionObject('active') } })
    assert(res.status === 200, 'subscription.created â†’ 200 acked')
    assert((await countSubscriptions({ stripeSubscriptionId: subscriptionId })) === 1, 'subscription.created upsert converged (no new row)')
    const withPrice = await findSubscriptionByStripeId(subscriptionId)
    assert(withPrice.stripePriceId === priceId, 'stripePriceId synced from subscription items')
    assert(withPrice.currentPeriodEnd instanceof Date, 'currentPeriodEnd hydrated from the subscription snapshot')
    log('  ok â€” subscription.created idempotent upsert + priceId sync')

    // --- cancel-at-period-end: status stays active, flag flips ---
    res = await signAndSend({
      id: evtId('sub_cape'),
      object: 'event',
      type: 'customer.subscription.updated',
      data: { object: subscriptionObject('active', { cancel_at_period_end: true }) },
    })
    assert(res.status === 200, 'cancel-at-period-end update â†’ 200 acked')
    await waitFor(async () => findSubscriptionByStripeId(subscriptionId).then((d) => (d?.cancelAtPeriodEnd ? d : null)), 15000, 'cancelAtPeriodEnd sync')
    ent = await getUserEntitlement(userId)
    assert(ent.premium === true && ent.cancelAtPeriodEnd === true, 'entitlement: premium + cancelAtPeriodEnd=true (access until period end)')
    log('  ok â€” cancel-at-period-end keeps access')

    // --- trialing â†’ premium ---
    res = await signAndSend({ id: evtId('sub_trial'), object: 'event', type: 'customer.subscription.updated', data: { object: subscriptionObject('trialing') } })
    assert(res.status === 200, 'trialing update â†’ 200 acked')
    ent = await waitFor(async () => getUserEntitlement(userId).then((e) => (e.status === 'trialing' && e.premium ? e : null)), 15000, 'trialing entitlement')
    log('  ok â€” trialing â†’ premium')

    // --- past_due â†’ premium (grace policy) ---
    res = await signAndSend({ id: evtId('sub_due'), object: 'event', type: 'customer.subscription.updated', data: { object: subscriptionObject('past_due') } })
    assert(res.status === 200, 'past_due update â†’ 200 acked')
    ent = await waitFor(async () => getUserEntitlement(userId).then((e) => (e.status === 'past_due' && e.premium ? e : null)), 15000, 'past_due entitlement')
    log('  ok â€” past_due â†’ premium (documented grace policy)')

    // --- unpaid / incomplete / incomplete_expired â†’ free ---
    for (const status of ['unpaid', 'incomplete', 'incomplete_expired']) {
      res = await signAndSend({ id: evtId(`sub_${status}`), object: 'event', type: 'customer.subscription.updated', data: { object: subscriptionObject(status) } })
      assert(res.status === 200, `${status} update â†’ 200 acked`)
      ent = await waitFor(async () => getUserEntitlement(userId).then((e) => (e.status === status && e.premium === false ? e : null)), 15000, `${status} entitlement`)
      log(`  ok â€” ${status} â†’ free`)
    }

    // --- stale active: period ended >24h ago, status still active â†’ free ---
    const staleEndSec = nowSec - 48 * 60 * 60
    res = await signAndSend({
      id: evtId('sub_stale'),
      object: 'event',
      type: 'customer.subscription.updated',
      data: { object: { ...subscriptionObject('active'), current_period_start: staleEndSec - 100, current_period_end: staleEndSec } },
    })
    assert(res.status === 200, 'stale-active update â†’ 200 acked')
    ent = await waitFor(async () => getUserEntitlement(userId).then((e) => (e.status === 'active' && e.premium === false ? e : null)), 15000, 'stale guard')
    log('  ok â€” stale active (periodEnd 48h past) â†’ free (fail closed)')

    // --- fresh active again â†’ premium ---
    res = await signAndSend({ id: evtId('sub_fresh'), object: 'event', type: 'customer.subscription.updated', data: { object: subscriptionObject('active') } })
    assert(res.status === 200, 'fresh active update â†’ 200 acked')
    ent = await waitFor(async () => getUserEntitlement(userId).then((e) => (e.status === 'active' && e.premium ? e : null)), 15000, 'fresh entitlement')
    log('  ok â€” fresh active â†’ premium')

    // --- invoice.payment_failed with unreachable Stripe â†’ graceful ack ---
    res = await signAndSend({
      id: evtId('invoice_failed'),
      object: 'event',
      type: 'invoice.payment_failed',
      data: { object: { id: `in_lc_${runId}`, object: 'invoice', subscription: subscriptionId, customer: customerId, attempt_count: 1 } },
    })
    assert(res.status === 200 && res.body.received === true, 'invoice.payment_failed (Stripe unreachable) â†’ 200 acked gracefully')
    log('  ok â€” invoice.payment_failed graceful when retrieve fails')

    // --- subscription.deleted â†’ free + canceledAt ---
    res = await signAndSend({
      id: evtId('sub_deleted'),
      object: 'event',
      type: 'customer.subscription.deleted',
      data: { object: subscriptionObject('canceled', { canceled_at: nowSec, current_period_end: undefined }) },
    })
    assert(res.status === 200, 'subscription.deleted â†’ 200 acked')
    ent = await waitFor(async () => getUserEntitlement(userId).then((e) => (e.status === 'canceled' && e.premium === false ? e : null)), 15000, 'deletion entitlement')
    const deletedSub = await findSubscriptionByStripeId(subscriptionId)
    assert(deletedSub.status === 'canceled', 'Subscription.status = canceled')
    assert(deletedSub.canceledAt instanceof Date, 'Subscription.canceledAt set on deletion')
    log('  ok â€” deletion â†’ free, canceledAt recorded')

    log('Phase B part 2 passed')

    // --- requirePremium middleware (unit, against REAL entitlement state) ---
    const makeRes = () => {
      const r = {}
      r.statusCode = null
      r.body = null
      r.status = (code) => { r.statusCode = code; return r }
      r.json = (b) => { r.body = b; return r }
      return r
    }
    // user currently canceled â†’ free
    let nexted = false
    const resFree = makeRes()
    await requirePremium({ user: { id: userId } }, resFree, () => { nexted = true })
    assert(nexted === false && resFree.statusCode === 403 && resFree.body?.error === 'PREMIUM_REQUIRED', 'requirePremium: canceled/free user â†’ 403 PREMIUM_REQUIRED')
    // unauthenticated
    nexted = false
    const resAnon = makeRes()
    await requirePremium({}, resAnon, () => { nexted = true })
    assert(nexted === false && resAnon.statusCode === 401, 'requirePremium: no user â†’ 401')
    // premium via legacy User.billing fallback (remove the Subscription doc)
    await deleteSubscriptions({ stripeSubscriptionId: subscriptionId })
    await mergeUserBilling(user._id, { tier: 'premium', subscriptionStatus: 'active' })
    nexted = false
    const resPrem = makeRes()
    await requirePremium({ user: { id: userId } }, resPrem, () => { nexted = true })
    assert(nexted === true && resPrem.statusCode === null, 'requirePremium: premium projection (legacy fallback) â†’ next()')
    ent = await getUserEntitlement(userId)
    assert(ent.premium === true && ent.status === 'active', 'legacy User.billing fallback â†’ premium')
    log('  ok â€” requirePremium middleware (401 / 403 / allow) + legacy fallback')

    // --- Subscription model validation + unique indexes ---
    let threw = false
    try {
      await createSubscription({ userId, stripeCustomerId: customerId, stripeSubscriptionId: `${marker}-bad`, status: 'bogus_status' })
    } catch { threw = true }
    assert(threw, 'Subscription rejects an invalid status')
    threw = false
    try {
      await createSubscription({ stripeCustomerId: customerId, stripeSubscriptionId: `${marker}-nouser`, status: 'active' })
    } catch { threw = true }
    assert(threw, 'Subscription rejects a missing userId')
    await createSubscription({ userId, stripeCustomerId: customerId, stripeSubscriptionId: `${marker}-dupe`, status: 'active' })
    let dupCode = null
    try {
      await createSubscription({ userId: `ffffffff${runId}`.padEnd(24, '0').slice(0, 24), stripeCustomerId: customerId, stripeSubscriptionId: `${marker}-dupe`, status: 'active' })
    } catch (error) {
      dupCode = error?.code
    }
    assert(dupCode === 11000, 'duplicate stripeSubscriptionId â†’ unique index 11000')
    log('  ok â€” Subscription model validation + unique indexes')
  } finally {
    await deleteSubscriptions({ userId: user._id.toString() })
    await deleteSubscriptions({ stripeSubscriptionId: `${marker}-dupe` })
    await deleteWebhookEvents(['checkout','sub_created','sub_cape','sub_trial','sub_due','sub_unpaid','sub_incomplete','sub_incomplete_expired','sub_stale','sub_fresh','invoice_failed','sub_deleted'].map((name) => `${marker}-evt-${name}`))
    await deleteUsersByIds([user._id])
    await assertMarkerClean(marker)
  }
}

const run = async () => {
  await runPhaseA()
  await runEntitlementPolicy()

  await runPhaseB()

  log('\nAll subscription lifecycle tests passed')
}

try {
  await run()
} catch (error) {
  log('TEST FAILURE:', error.stack || error.message)
  process.exitCode = 1
} finally {
  fs.writeFileSync(new URL('./subscription-lifecycle-report.txt', import.meta.url), lines.join('\n') + '\n')
}

