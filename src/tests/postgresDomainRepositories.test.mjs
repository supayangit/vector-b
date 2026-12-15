import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createTestUser, deleteUsersByIds, findUserById, mergeUserBilling } from '../repositories/userRepository.js'
import { createSubscription, countSubscriptions, findSubscriptionByStripeId, upsertSubscriptionByStripeId, deleteSubscriptions } from '../repositories/subscriptionRepository.js'
import { claimWebhookEvent, findWebhookEvent, markWebhookEventProcessed, deleteWebhookEvents } from '../repositories/webhookEventRepository.js'
import { findAppearanceSettings, upsertAppearanceSettings } from '../repositories/appearanceSettingsRepository.js'
import { createAdminActivity, listAdminActivities, countAdminActivities, deleteAdminActivities } from '../repositories/adminActivityRepository.js'
import { withTransaction, closePool } from '../config/pg.js'

const suffix = randomUUID().replaceAll('-', '')
const marker = `pgtest-domain-${suffix}`
const user = await createTestUser({ email: `${marker}@test.invalid`, name: `${marker} Repository test`, role: 'admin' })
const subscriptionId = `${marker}-subscription`
const eventId = `${marker}-webhook`
let activityId
let passed = 0
const check = (condition, message) => { assert.ok(condition, message); passed += 1 }

try {
  const created = await createSubscription({ userId: user.id, stripeCustomerId: `${marker}-customer`, stripeSubscriptionId: subscriptionId, status: 'active' })
  check(created.id.length === 24 && created.id === created._id, 'subscription serializer returns text id and _id')
  check(created.userId === user.id && created.status === 'active' && created.plan === 'premium', 'subscription fields serialize to API names')
  const updated = await upsertSubscriptionByStripeId({ userId: user.id, stripeCustomerId: `${marker}-customer`, stripeSubscriptionId: subscriptionId, status: 'past_due', cancelAtPeriodEnd: true })
  check(updated.id === created.id && updated.status === 'past_due' && updated.cancelAtPeriodEnd, 'upsert by Stripe id preserves identity and updates the projection')
  check((await findSubscriptionByStripeId(subscriptionId)).currentPeriodEnd === null, 'nullable dates remain null')
  check(await countSubscriptions({ userId: user.id }) === 1, 'subscription count filters by user')
  await assert.rejects(createSubscription({ userId: user.id, stripeCustomerId: `cus_${suffix}`, stripeSubscriptionId: subscriptionId, status: 'active' }), (error) => error.code === 11000 && error.statusCode === 409)
  passed += 1
  await assert.rejects(createSubscription({ userId: user.id, stripeCustomerId: `${marker}-customer`, stripeSubscriptionId: `${marker}-bad`, status: 'invalid' }), (error) => error.name === 'ValidationError' && error.statusCode === 400)
  passed += 1

  let rollbackFailed = false
  const originalUser = await findUserById(user.id)
  try {
    await withTransaction(async (tx) => {
      await upsertSubscriptionByStripeId({ userId: user.id, stripeCustomerId: `${marker}-customer`, stripeSubscriptionId: `${marker}-rollback`, status: 'active' }, tx)
      await mergeUserBilling(user.id, { tier: 'premium', stripeSubscriptionId: `${marker}-rollback` }, tx)
      throw new Error('intentional transaction rollback')
    })
  } catch { rollbackFailed = true }
  const rolledBackUser = await findUserById(user.id)
  check(rollbackFailed && await countSubscriptions({ stripeSubscriptionId: `${marker}-rollback` }) === 0 && JSON.stringify(rolledBackUser.billing) === JSON.stringify(originalUser.billing), 'transaction rollback removes subscription and user billing projection together')

  const claims = await Promise.all(Array.from({ length: 8 }, () => claimWebhookEvent({ stripeEventId: eventId, type: 'invoice.paid' })))
  check(claims.filter((claim) => claim.claimed).length === 1, 'concurrent webhook claims have exactly one winner')
  await markWebhookEventProcessed(eventId)
  check((await findWebhookEvent(eventId)).processedAt instanceof Date, 'webhook processed timestamp persists')

  const oldAppearance = await findAppearanceSettings()
  await assert.rejects(upsertAppearanceSettings({ colorGroup: 'nope', surfaceMode: 'group' }), (error) => error.statusCode === 400)
  passed += 1
  await withTransaction(async (tx) => {
    const saved = await upsertAppearanceSettings({ colorGroup: 'ocean', surfaceMode: 'neutral', updatedBy: user.id }, tx)
    check(saved._id === 'global' && saved.colorGroup === 'ocean' && saved.updatedBy === user.id, 'appearance singleton serializes persisted fields')
    throw new Error('rollback singleton test write')
  }).catch(() => {})
  check(JSON.stringify(await findAppearanceSettings()) === JSON.stringify(oldAppearance), 'appearance write is atomic and test leaves singleton unchanged')

  const activity = await createAdminActivity({ actorId: user.id, actorType: 'admin', action: `${marker}-activity`, entityType: 'test', entityId: suffix.slice(0, 24), metadata: { name: 'repo test' } })
  activityId = activity.id
  check(activity.id.length === 24 && activity.actorId === user.id, 'activity serializer preserves actor identity')
  const listed = await listAdminActivities({ type: 'admin', search: marker, limit: 5 })
  check(listed.total >= 1 && listed.activities.some((row) => row.id === activityId && row.actor.role === 'admin' && row.actor.name === `${marker} Repository test`), 'activity filtering, pagination and actor join return matching row')
  check(await countAdminActivities({ type: 'admin' }) >= 1, 'activity count honors actor type')
  check((await deleteAdminActivities([activityId])).deletedCount === 1, 'activity deleteMany returns deletedCount')

  console.log(`PostgreSQL domain repositories passed (${passed} assertions).`)
} finally {
  if (activityId) await deleteAdminActivities([activityId])
  await deleteSubscriptions({ userId: user.id })
  await deleteSubscriptions({ stripeSubscriptionId: `${marker}-rollback` })
  await deleteWebhookEvents([eventId])
  await deleteUsersByIds([user.id])
  await (await import('./helpers/assertMarkerClean.mjs')).assertMarkerClean(marker)
  await closePool()
}
