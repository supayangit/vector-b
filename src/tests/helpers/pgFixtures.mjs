import assert from 'node:assert/strict'
import { getPool, withTransaction } from '../../config/pg.js'
import { generateId } from '../../utils/id.js'
import { createTestUser, deleteUserContent, deleteUsersByIds } from '../../repositories/userRepository.js'
import { createVideo, deleteVideoWithDependents, replaceVideoCategories, replaceVideoTags } from '../../repositories/videoRepository.js'
import { createCategory, replaceCategoryTags } from '../../repositories/categoryRepository.js'
import { createTag, replaceTagCategories } from '../../repositories/tagRepository.js'
import { createComment } from '../../repositories/commentRepository.js'
import { setCommentLike } from '../../repositories/commentLikeRepository.js'
import { upsertInteraction } from '../../repositories/interactionRepository.js'
import { upsertSave } from '../../repositories/saveRepository.js'
import { createReport } from '../../repositories/reportRepository.js'
import { upsertWatchHistory } from '../../repositories/watchHistoryRepository.js'
import { upsertTelemetryHeartbeat } from '../../repositories/telemetryRepository.js'
import { createSubscription } from '../../repositories/subscriptionRepository.js'
import { createAdminActivity, deleteAdminActivities } from '../../repositories/adminActivityRepository.js'
import { isTransientNetworkCode } from './runnerFailureClassification.mjs'

const tableNames = ['"user"','videos','categories','tags','comments','comment_likes','interactions','saves','reports','watch_history','telemetry','subscriptions','admin_activities']
const errorCode = (error) => error?.code || error?.cause?.code || error?.cause?.cause?.code || error?.syscall || error?.cause?.syscall || 'unknown'
const withCleanupRetry = async (operation) => {
  for (let attempt = 1; ; attempt += 1) {
    try { return await operation() }
    catch (error) {
      const code = errorCode(error)
      if (!isTransientNetworkCode(code) || attempt >= 3) {
        if (isTransientNetworkCode(code)) console.error(`[test-cleanup] failed after ${attempt} attempts; run pnpm test:sweep (code=${code})`)
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt))
    }
  }
}
export const createPgFixtures = (label = 'pgtest') => {
  const prefix = `pgtest-${label}-${generateId()}`
  const ids = { users: new Set(), videos: new Set(), categories: new Set(), tags: new Set(), comments: new Set(), reports: new Set(), subscriptions: new Set(), activities: new Set(), sessionTokens: new Set() }
  const tracked = (kind, row) => { if (row?._id || row?.id) ids[kind].add(String(row._id || row.id)); return row }
  const fixtures = {
    prefix, ids,
    track: (kind, row) => tracked(kind, row),
    adoptUser: (user) => tracked('users', user),
    user: async ({ role = 'user', name = 'User' } = {}) => tracked('users', await createTestUser({ email: `${prefix}-${generateId()}@example.invalid`, name: `${prefix} ${name}`, role })),
    admin: async (options = {}) => fixtures.user({ ...options, role: 'admin', name: options.name || 'Admin' }),
    category: async (options = {}) => tracked('categories', await createCategory({ ...options, name: `${prefix} ${options.name || 'Category'}`, slug: `${prefix}-${options.slug || generateId()}` })),
    tag: async (options = {}) => tracked('tags', await createTag({ ...options, name: `${prefix} ${options.name || 'Tag'}`, slug: `${prefix}-${options.slug || generateId()}` })),
    video: async (uploaderId, options = {}) => tracked('videos', await createVideo({ ...options, title: `${prefix} ${options.title || 'Video'}`, slug: `${prefix}-${options.slug || generateId()}`, uploaderId, status: options.status || 'published' })),
    comment: async (videoId, userId, options = {}) => tracked('comments', await createComment({ ...options, videoId, userId, text: `${prefix} ${options.text || 'Comment'}` })),
    commentLike: (commentId, userId, liked = true) => setCommentLike({ commentId, userId, liked }),
    linkCategoryTags: (categoryId, tagIds) => replaceCategoryTags(categoryId, tagIds),
    linkTagCategories: (tagId, categoryIds) => replaceTagCategories(tagId, categoryIds),
    linkVideoCategories: (videoId, categoryIds) => replaceVideoCategories(videoId, categoryIds),
    linkVideoTags: (videoId, tagIds) => replaceVideoTags(videoId, tagIds),
    interaction: (userId, videoId, interaction = 'liked') => upsertInteraction({ userId, videoId, interaction }),
    save: (userId, videoId) => upsertSave({ userId, videoId }),
    report: async (userId, videoId, options = {}) => tracked('reports', await createReport({ ...options, userId, videoId, reason: options.reason || 'Harmful or dangerous content', description: `${prefix} ${options.description || ''}` })),
    watchHistory: (userId, videoId, options = {}) => upsertWatchHistory({ userId, videoId, ...options }),
    telemetry: async (videoId, sessionToken = generateId(), options = {}) => { const markedToken = `${prefix}-${sessionToken}`; ids.sessionTokens.add(markedToken); return upsertTelemetryHeartbeat({ ...options, videoId, sessionToken: markedToken, currentTime: 1 }) },
    subscription: async (userId, options = {}) => tracked('subscriptions', await createSubscription({ ...options, userId, stripeCustomerId: `${prefix}-cus-${generateId()}`, stripeSubscriptionId: `${prefix}-sub-${generateId()}`, status: options.status || 'active' })),
    activity: async (actorId, entityId, options = {}) => tracked('activities', await createAdminActivity({ ...options, actorId, entityId, actorType: 'admin', action: `${prefix}-${options.action || 'test'}`, entityType: 'test' })),
    cleanup: async () => {
      await withCleanupRetry(async () => {
        await withTransaction(async (tx) => {
          await tx.query('DELETE FROM admin_activities WHERE action LIKE $1 OR actor_user_id=ANY($2::text[])', [`${prefix}-%`, [...ids.users]])
          if (ids.activities.size) await deleteAdminActivities([...ids.activities], tx)
          if (ids.subscriptions.size) await tx.query('DELETE FROM subscriptions WHERE id=ANY($1::text[])', [[...ids.subscriptions]])
          if (ids.reports.size) await tx.query('DELETE FROM reports WHERE id=ANY($1::text[])', [[...ids.reports]])
          if (ids.sessionTokens.size) await tx.query('DELETE FROM telemetry WHERE session_token=ANY($1::text[])', [[...ids.sessionTokens]])
          for (const id of ids.videos) await deleteVideoWithDependents(id, tx)
          for (const id of ids.users) await deleteUserContent(id, tx)
          if (ids.users.size) await deleteUsersByIds([...ids.users], tx)
          if (ids.categories.size) await tx.query('DELETE FROM categories WHERE id=ANY($1::text[])', [[...ids.categories]])
          if (ids.tags.size) await tx.query('DELETE FROM tags WHERE id=ANY($1::text[])', [[...ids.tags]])
        })
        await fixtures.assertNoLeftovers()
      })
    },
    assertNoLeftovers: async () => {
      const pool = getPool()
      const checks = [
        ['"user"', 'email', `${prefix}-%`], ['"user"', 'name', `${prefix}%`], ['videos', 'slug', `${prefix}-%`],
        ['categories', 'slug', `${prefix}-%`], ['tags', 'slug', `${prefix}-%`], ['telemetry', 'session_token', `${prefix}-%`],
        ['admin_activities', 'action', prefix], ['subscriptions', 'stripe_customer_id', `${prefix}-%`], ['subscriptions', 'stripe_subscription_id', `${prefix}-%`],
        ['"session"', 'token', `${prefix}%`], ['"account"', '"accountId"', `${prefix}%`], ['"verification"', 'identifier', `${prefix}%`],
        ['webhook_events', 'stripe_event_id', `${prefix}%`], ['webhook_events', 'type', `${prefix}%`],
      ]
      for (const [table, column, value] of checks) {
        const { rows } = await pool.query(`SELECT count(*)::int AS count FROM ${table} WHERE ${column} LIKE $1`, [value])
        assert.equal(rows[0].count, 0, `leftover ${table}.${column} rows for ${prefix}`)
      }
      for (const [table, trackedIds] of Object.entries({ videos: ids.videos, categories: ids.categories, tags: ids.tags, comments: ids.comments, reports: ids.reports, subscriptions: ids.subscriptions, admin_activities: ids.activities })) {
        if (!trackedIds.size) continue
        assert(tableNames.includes(table))
        const { rows } = await pool.query(`SELECT count(*)::int AS count FROM ${table} WHERE id=ANY($1::text[])`, [[...trackedIds]])
        assert.equal(rows[0].count, 0, `tracked ${table} rows remain for ${prefix}`)
      }
      const relatedChecks = [
        ['"session"','"userId"',[...ids.users]], ['"account"','"userId"',[...ids.users]],
        ['video_categories','video_id',[...ids.videos]], ['video_tags','video_id',[...ids.videos]],
        ['category_tags','category_id',[...ids.categories]], ['category_tags','tag_id',[...ids.tags]],
        ['comments','video_id',[...ids.videos]], ['comments','user_id',[...ids.users]],
        ['comment_likes','comment_id',[...ids.comments]], ['comment_likes','user_id',[...ids.users]],
        ['interactions','video_id',[...ids.videos]], ['interactions','user_id',[...ids.users]],
        ['saves','video_id',[...ids.videos]], ['saves','user_id',[...ids.users]],
        ['watch_history','video_id',[...ids.videos]], ['watch_history','user_id',[...ids.users]],
        ['reports','video_id',[...ids.videos]], ['reports','user_id',[...ids.users]],
        ['telemetry','video_id',[...ids.videos]], ['telemetry','user_id',[...ids.users]],
        ['admin_activities','actor_user_id',[...ids.users]], ['subscriptions','user_id',[...ids.users]],
      ]
      for (const [table,column,values] of relatedChecks) {
        if (!values.length) continue
        const { rows } = await pool.query(`SELECT count(*)::int AS count FROM ${table} WHERE ${column}=ANY($1::text[])`, [values])
        assert.equal(rows[0].count, 0, `leftover related rows in ${table} for ${prefix}`)
      }
      if (ids.sessionTokens.size) {
        const { rows } = await pool.query('SELECT count(*)::int AS count FROM telemetry WHERE session_token=ANY($1::text[])', [[...ids.sessionTokens]])
        assert.equal(rows[0].count, 0, `leftover telemetry rows for ${prefix}`)
      }
      return true
    },
  }
  return fixtures
}
