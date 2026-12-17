// Premium entitlement test â€” effectivePremium = admin bypass OR valid
// subscription entitlement.
//
// Phase A (no DB required): the admin bypass short-circuits BEFORE any
//   database work, so it is assertable with a garbage userId; role
//   case-insensitivity and the isAdminRole classifier live here too.
// Phase B (skipped when PostgreSQL is unreachable): the full matrix against real
//   User/Subscription documents â€” normal free/active/cancel-at-period-end/
//   trialing/past_due/canceled users, admins with no subscription / free
//   billing / no billing field at all, requirePremium enforcement for both
//   roles, the syncSubscriptionFromStripe session projection (incl. the new
//   billing.cancelAtPeriodEnd), and the "admins never get a Subscription
//   row" guarantee.
//
// getUserEntitlement(userId) stays backward compatible (no options â†’ pure
// subscription entitlement); access-facing callers pass { role }.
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

const { createTestUser, deleteUsersByIds, findUserById, replaceUserBilling } = await import('./helpers/postgresUsers.mjs')
const { createSubscription, countSubscriptions, deleteSubscriptions } = await import('../repositories/subscriptionRepository.js')
const { assertMarkerClean } = await import('./helpers/assertMarkerClean.mjs')
const { getUserEntitlement } = await import('../services/billing/entitlementService.js')
const { syncSubscriptionFromStripe } = await import('../services/billing/subscriptionService.js')
const { requirePremium } = await import('../middlewares/requirePremium.js')
const { isAdminRole } = await import('../middlewares/authMiddleware.js')

const runPhaseA = async () => {
  log('\n--- Phase A: admin bypass + role classifier (no DB) ---')

  // The bypass short-circuits BEFORE any database work â€” a garbage userId
  // must not matter for an admin.
  let ent = await getUserEntitlement('ffffffffffffffffffffffff', { role: 'admin' })
  assert(ent.premium === true && ent.tier === 'premium', 'admin role â†’ effective Premium (no DB needed)')
  assert(
    ent.status === null && ent.currentPeriodEnd === null && ent.cancelAtPeriodEnd === false,
    'admin entitlement carries no Stripe subscription semantics (status null)'
  )

  ent = await getUserEntitlement('ffffffffffffffffffffffff', { role: 'ADMIN' })
  assert(ent.premium === true, 'admin role match is case-insensitive')

  ent = await getUserEntitlement('not-a-valid-project-id', { role: 'publisher' })
  assert(ent.premium === false && ent.tier === 'free', 'non-admin role does NOT bypass (invalid id â†’ free)')

  ent = await getUserEntitlement('not-a-valid-project-id')
  assert(ent.premium === false && ent.status === null, 'no role + invalid id â†’ free (backward compatible)')

  assert(isAdminRole('admin') === true && isAdminRole('ADMIN') === true, 'isAdminRole matches declared admin roles')
  assert(
    isAdminRole('user') === false && isAdminRole(undefined) === false && isAdminRole('') === false,
    'isAdminRole rejects non-admin/absent roles'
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

const makeRes = () => {
  const res = { statusCode: null, body: null }
  res.status = (code) => { res.statusCode = code; return res }
  res.json = (body) => { res.body = body; return res }
  return res
}

const runPhaseB = async () => {
  log('\n--- Phase B: effective Premium matrix (DB required) ---')

  const runId = Date.now().toString(36)
  const marker = `pgtest-entitlement-${runId}`
  const nowSec = Math.floor(Date.now() / 1000)
  const futureEnd = new Date((nowSec + 30 * 86400) * 1000)

  const freeUser = await createTestUser({ email: `${marker}-free@VECTOR.test`, name: `${marker} Free`, role: 'user' })
  const subUser = await createTestUser({ email: `${marker}-sub@VECTOR.test`, name: `${marker} Subscriber`, role: 'user' })
  const cancelUser = await createTestUser({ email: `${marker}-cancel@VECTOR.test`, name: `${marker} Canceling`, role: 'user' })
  const trialUser = await createTestUser({ email: `${marker}-trial@VECTOR.test`, name: `${marker} Trialing`, role: 'user' })
  const dueUser = await createTestUser({ email: `${marker}-due@VECTOR.test`, name: `${marker} PastDue`, role: 'user' })
  const canceledUser = await createTestUser({ email: `${marker}-gone@VECTOR.test`, name: `${marker} Canceled`, role: 'user' })
  const syncUser = await createTestUser({ email: `${marker}-sync@VECTOR.test`, name: `${marker} Sync`, role: 'user' })
  const adminUser = await createTestUser({ email: `${marker}-admin@VECTOR.test`, name: `${marker} Admin`, role: 'admin' })
  const adminFreeTier = await createTestUser({
    email: `${marker}-adminfree@VECTOR.test`,
    name: `${marker} Admin FreeTier`,
    role: 'admin',
    billing: { tier: 'free', subscriptionStatus: null },
  })

  await createSubscription({
    userId: subUser._id.toString(),
    stripeCustomerId: `${marker}-cus-sub`,
    stripeSubscriptionId: `${marker}-sub-active`,
    plan: 'premium',
    status: 'active',
    currentPeriodStart: new Date(nowSec * 1000),
    currentPeriodEnd: futureEnd,
    cancelAtPeriodEnd: false,
  })
  await createSubscription({
    userId: cancelUser._id.toString(),
    stripeCustomerId: `${marker}-cus-cancel`,
    stripeSubscriptionId: `${marker}-sub-cancel`,
    plan: 'premium',
    status: 'active',
    currentPeriodStart: new Date(nowSec * 1000),
    currentPeriodEnd: futureEnd,
    cancelAtPeriodEnd: true,
  })
  await createSubscription({
    userId: trialUser._id.toString(),
    stripeCustomerId: `${marker}-cus-trial`,
    stripeSubscriptionId: `${marker}-sub-trial`,
    plan: 'premium',
    status: 'trialing',
    currentPeriodEnd: futureEnd,
  })
  await createSubscription({
    userId: dueUser._id.toString(),
    stripeCustomerId: `${marker}-cus-due`,
    stripeSubscriptionId: `${marker}-sub-due`,
    plan: 'premium',
    status: 'past_due',
    currentPeriodEnd: futureEnd,
  })
  await createSubscription({
    userId: canceledUser._id.toString(),
    stripeCustomerId: `${marker}-cus-gone`,
    stripeSubscriptionId: `${marker}-sub-gone`,
    plan: 'premium',
    status: 'canceled',
    currentPeriodEnd: futureEnd,
  })

  try {
    // 1. Normal free user â†’ premium=false (with and without the role option)
    let ent = await getUserEntitlement(freeUser._id.toString(), { role: 'user' })
    assert(ent.premium === false && ent.tier === 'free', 'normal free user â†’ premium=false')
    ent = await getUserEntitlement(freeUser._id.toString())
    assert(ent.premium === false, 'normal free user (role-blind call) â†’ premium=false')

    // 2. Normal active subscriber â†’ premium=true (existing policy untouched)
    ent = await getUserEntitlement(subUser._id.toString(), { role: 'user' })
    assert(
      ent.premium === true && ent.tier === 'premium' && ent.status === 'active',
      'normal active subscriber â†’ premium=true'
    )
    assert(
      ent.currentPeriodEnd && ent.currentPeriodEnd.getTime() === futureEnd.getTime(),
      'currentPeriodEnd surfaced from the Subscription projection'
    )

    // 3. Trialing subscriber â†’ premium=true (existing policy)
    ent = await getUserEntitlement(trialUser._id.toString(), { role: 'user' })
    assert(ent.premium === true && ent.status === 'trialing', 'trialing subscriber â†’ premium=true (existing policy)')

    // 4. past_due subscriber â†’ premium=true (existing grace policy)
    ent = await getUserEntitlement(dueUser._id.toString(), { role: 'user' })
    assert(ent.premium === true && ent.status === 'past_due', 'past_due subscriber â†’ premium=true (grace policy)')

    // 5. Canceled subscriber â†’ premium=false
    ent = await getUserEntitlement(canceledUser._id.toString(), { role: 'user' })
    assert(ent.premium === false && ent.status === 'canceled', 'canceled subscriber â†’ premium=false')

    // 6. Cancel-at-period-end subscriber â†’ STILL Premium until period end
    ent = await getUserEntitlement(cancelUser._id.toString(), { role: 'user' })
    assert(
      ent.premium === true && ent.cancelAtPeriodEnd === true && ent.status === 'active',
      'cancel-at-period-end subscriber â†’ premium=true until currentPeriodEnd'
    )

    // 6-8. Admins â€” Premium with NO subscription, NO matter what billing says
    ent = await getUserEntitlement(adminUser._id.toString(), { role: 'admin' })
    assert(
      ent.premium === true && ent.tier === 'premium' && ent.status === null,
      'admin without subscription â†’ premium=true (status null = no Stripe sub)'
    )
    ent = await getUserEntitlement(adminFreeTier._id.toString(), { role: 'admin' })
    assert(
      ent.premium === true && ent.status === null,
      'admin with billing.tier=free â†’ premium=true (role bypass wins)'
    )

    // Admin with NO billing field at all (legacy/pre-declaration documents)
    await replaceUserBilling(adminUser._id, null)
    ent = await getUserEntitlement(adminUser._id.toString(), { role: 'admin' })
    assert(ent.premium === true, 'admin with no billing field at all â†’ premium=true')

    // 9/10. Admins must NEVER have a Subscription row (no fake records)
    const adminSubCount = await countSubscriptions({ userId: adminUser._id.toString() })
    assert(adminSubCount === 0, 'admin entitlement resolution created no Subscription record')
    const adminFreeSubCount = await countSubscriptions({ userId: adminFreeTier._id.toString() })
    assert(adminFreeSubCount === 0, 'admin free-tier entitlement resolution created no Subscription record')

    // 11. The session projection: active subscription â†’ billing.tier=premium,
    //     subscriptionStatus=active, cancelAtPeriodEnd surfaced (written by the
    //     SAME syncSubscriptionFromStripe the webhook/verify-session use)
    const synced = await syncSubscriptionFromStripe({
      userId: syncUser._id.toString(),
      customerId: `${marker}-cus-sync`,
      subscription: {
        id: `${marker}-sub-sync`,
        object: 'subscription',
        customer: `${marker}-cus-sync`,
        status: 'active',
        current_period_start: nowSec,
        current_period_end: nowSec + 30 * 86400,
        cancel_at_period_end: false,
        items: { data: [{ price: { id: `${marker}-price` } }] },
        metadata: { userId: syncUser._id.toString() },
      },
    })
    assert(synced.user && synced.tier === 'premium', 'syncSubscriptionFromStripe â†’ tier premium')
    const syncedDoc = await findUserById(syncUser._id)
    assert(
      syncedDoc.billing.tier === 'premium' && syncedDoc.billing.subscriptionStatus === 'active',
      "active subscription â†’ billing.tier=premium + subscriptionStatus=active (session payload)"
    )
    assert(
      syncedDoc.billing.cancelAtPeriodEnd === false && syncedDoc.billing.currentPeriodEnd instanceof Date,
      'billing.cancelAtPeriodEnd + currentPeriodEnd projected for the session'
    )

    // 19. requirePremium enforcement â€” server-authoritative for both roles
    let nexted = false
    let resAdmin = makeRes()
    const reqAdmin = { user: { id: adminUser._id.toString(), role: 'admin' } }
    await requirePremium(reqAdmin, resAdmin, () => { nexted = true })
    assert(nexted === true && resAdmin.statusCode === null, 'requirePremium: admin without subscription â†’ allowed')
    assert(reqAdmin.entitlement?.premium === true, 'requirePremium attaches the admin effective entitlement')

    nexted = false
    let resFree = makeRes()
    await requirePremium({ user: { id: freeUser._id.toString(), role: 'user' } }, resFree, () => { nexted = true })
    assert(nexted === false && resFree.statusCode === 403, 'requirePremium: normal free user â†’ 403')

    nexted = false
    let resSub = makeRes()
    await requirePremium({ user: { id: subUser._id.toString(), role: 'user' } }, resSub, () => { nexted = true })
    assert(nexted === true && resSub.statusCode === null, 'requirePremium: normal active subscriber â†’ allowed')

    log('Phase B passed')
  } finally {
    // Cleanup: users + this run's Subscription rows
    await Promise.all(['active','cancel','trial','due','gone','sync'].map((suffix) => deleteSubscriptions({ stripeSubscriptionId: `${marker}-sub-${suffix}` })))
    await deleteUsersByIds([freeUser, subUser, cancelUser, trialUser, dueUser, canceledUser, syncUser, adminUser, adminFreeTier].map((user) => user._id))
    await assertMarkerClean(marker)
  }
}

const run = async () => {
  await runPhaseA()

  await runPhaseB()

  log('\nAll premium entitlement tests passed')
}

try {
  await run()
} catch (error) {
  log('TEST FAILURE:', error.stack || error.message)
  process.exitCode = 1
} finally {
  fs.writeFileSync(
    new URL('./premium-entitlement-test-report.txt', import.meta.url),
    lines.join('\n') + '\n'
  )
}

