import { getPool, withTransaction } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { withDatabaseErrorMapping } from '../db/errors.js'

const mapUser = (row) => row && ({
  ...row,
  id: String(row.id),
  _id: String(row.id),
  billing: row.billing && typeof row.billing === 'object'
    ? { ...row.billing, currentPeriodEnd: row.billing.currentPeriodEnd ? new Date(row.billing.currentPeriodEnd) : null }
    : row.billing,
})
const columns = `id, name, email, "emailVerified", image, "createdAt", "updatedAt", role, age, gender, country, "isActive", billing`

const execute = (executor) => executor || getPool()

export const findUserById = async (id, executor) => {
  const { rows } = await execute(executor).query(`SELECT ${columns} FROM "user" WHERE id = $1 LIMIT 1`, [String(id)])
  return mapUser(rows[0])
}

export const findUserByEmail = async (email, executor) => {
  const { rows } = await execute(executor).query(`SELECT ${columns} FROM "user" WHERE lower(email) = lower($1) LIMIT 1`, [String(email)])
  return mapUser(rows[0])
}

export const findManyUsersByIds = async (ids, executor) => {
  const uniqueIds = [...new Set((ids || []).filter(Boolean).map(String))]
  if (!uniqueIds.length) return []
  const { rows } = await execute(executor).query(`SELECT ${columns} FROM "user" WHERE id = ANY($1::text[])`, [uniqueIds])
  return rows.map(mapUser)
}

export const findUsersByEmails = async (emails, executor) => {
  const uniqueEmails = [...new Set((emails || []).filter(Boolean).map(String))]
  if (!uniqueEmails.length) return []
  const { rows } = await execute(executor).query(`SELECT ${columns} FROM "user" WHERE email = ANY($1::text[])`, [uniqueEmails])
  return rows.map(mapUser)
}

export const updateUserProfile = async (id, fields, executor) => {
  const allowed = { name: 'name', age: 'age', gender: 'gender', country: 'country', image: 'image' }
  const entries = Object.entries(fields || {}).filter(([key]) => allowed[key])
  if (!entries.length) return findUserById(id, executor)
  const assignments = entries.map(([key], i) => `"${allowed[key]}" = $${i + 2}`).join(', ')
  const { rows } = await execute(executor).query(`UPDATE "user" SET ${assignments}, "updatedAt" = now() WHERE id = $1 RETURNING ${columns}`,
    [String(id), ...entries.map(([, value]) => value)])
  return mapUser(rows[0])
}

export const updateUserAccess = async (id, fields, executor) => {
  const entries = Object.entries(fields || {}).filter(([key]) => ['role', 'isActive', 'emailVerified'].includes(key))
  if (!entries.length) return findUserById(id, executor)
  const names = { role: 'role', isActive: 'isActive', emailVerified: 'emailVerified' }
  const assignments = entries.map(([key], i) => `"${names[key]}" = $${i + 2}`).join(', ')
  const { rows } = await execute(executor).query(`UPDATE "user" SET ${assignments}, "updatedAt" = now() WHERE id = $1 RETURNING ${columns}`,
    [String(id), ...entries.map(([, value]) => value)])
  return mapUser(rows[0])
}

export const mergeUserBilling = async (id, patch, executor) => {
  const { rows } = await execute(executor).query(
    `UPDATE "user" SET billing = COALESCE(billing, '{}'::jsonb) || $2::jsonb, "updatedAt" = now()
     WHERE id = $1 RETURNING ${columns}`,
    [String(id), JSON.stringify(patch || {})],
  )
  return mapUser(rows[0])
}

export const replaceUserBilling = async (id, billing, executor) => {
  const { rows } = await execute(executor).query(`UPDATE "user" SET billing = $2::jsonb, "updatedAt" = now() WHERE id = $1 RETURNING ${columns}`,
    [String(id), JSON.stringify(billing)])
  return mapUser(rows[0])
}

export const findUserByStripeCustomerId = async (customerId, executor) => {
  const { rows } = await execute(executor).query(`SELECT ${columns} FROM "user" WHERE billing->>'stripeCustomerId' = $1 LIMIT 1`, [String(customerId)])
  return mapUser(rows[0])
}

export const findUserByStripeSubscriptionId = async (subscriptionId, executor) => {
  const { rows } = await execute(executor).query(`SELECT ${columns} FROM "user" WHERE billing->>'stripeSubscriptionId' = $1 LIMIT 1`, [String(subscriptionId)])
  return mapUser(rows[0])
}

export const countUsers = async ({ active, createdAfter } = {}, executor) => {
  const conditions = []
  const values = []
  if (typeof active === 'boolean') { values.push(active); conditions.push(`"isActive" = $${values.length}`) }
  if (createdAfter) { values.push(createdAfter); conditions.push(`"createdAt" >= $${values.length}`) }
  const { rows } = await execute(executor).query(`SELECT count(*)::int AS count FROM "user"${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''}`, values)
  return rows[0].count
}

export const listUsers = async ({ page = 1, limit = 15, search = '', role = '', status = '' } = {}, executor) => {
  const values = []
  const conditions = []
  if (search) { values.push(`%${String(search).trim()}%`); conditions.push(`(name ILIKE $${values.length} OR email ILIKE $${values.length})`) }
  if (role) { values.push(String(role)); conditions.push(`role = $${values.length}`) }
  if (status === 'active' || status === 'suspended') { values.push(status === 'active'); conditions.push(`"isActive" = $${values.length}`) }
  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''
  const countResult = await execute(executor).query(`SELECT count(*)::int AS count FROM "user"${where}`, values)
  const safePage = Math.max(1, Number(page) || 1)
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 15))
  const pageValues = [...values, safeLimit, (safePage - 1) * safeLimit]
  const { rows } = await execute(executor).query(
    `SELECT ${columns}, CASE WHEN role = 'admin' THEN 0 WHEN billing->>'tier' = 'premium' THEN 1 ELSE 2 END AS "tierRank"
     FROM "user"${where} ORDER BY "tierRank", "createdAt", id LIMIT $${pageValues.length - 1} OFFSET $${pageValues.length}`,
    pageValues,
  )
  return { users: rows.map(({ tierRank, ...user }) => mapUser(user)), total: countResult.rows[0].count, page: safePage, limit: safeLimit }
}

export const deleteUserById = async (id, executor) => {
  const { rows } = await execute(executor).query(`DELETE FROM "user" WHERE id = $1 RETURNING ${columns}`, [String(id)])
  return mapUser(rows[0])
}

export const createTestUser = async ({ id = generateId(), email, name, role = 'user', emailVerified = true, image = null, billing }, executor) => {
  const { rows } = await execute(executor).query(
    `INSERT INTO "user" (id, email, name, role, "emailVerified", image) VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${columns}`,
    [id, email, name, role, emailVerified, image],
  )
  const user = mapUser(rows[0])
  return billing === undefined ? user : replaceUserBilling(id, billing, executor)
}

export const deleteUsersByIds = async (ids, executor) => {
  const uniqueIds = [...new Set((ids || []).filter(Boolean).map(String))]
  if (!uniqueIds.length) return 0
  const { rowCount } = await execute(executor).query('DELETE FROM "user" WHERE id = ANY($1::text[])', [uniqueIds])
  return rowCount
}

// Delete the Better Auth user only after correcting denormalized counters that
// PostgreSQL's cascading deletes cannot maintain. Caller should pass its
// transaction executor when composing this with authorization/audit work.
export const deleteUserContent = async (userId, executor) => {
  if (!executor) return withTransaction((client) => deleteUserContent(userId, client))
  return withDatabaseErrorMapping(async () => {
    const id = String(userId)
    const countsResult = await executor.query(`
      WITH RECURSIVE deleted_comments(id,video_id,parent_id) AS (
        SELECT id,video_id,parent_id FROM comments WHERE user_id=$1
        UNION
        SELECT child.id,child.video_id,child.parent_id
        FROM comments child JOIN deleted_comments parent ON child.parent_id=parent.id
      )
      SELECT
        (SELECT count(*)::int FROM deleted_comments) AS comments,
        (SELECT count(*)::int FROM comment_likes WHERE user_id=$1) AS user_comment_likes,
        (SELECT count(*)::int FROM comment_likes cl JOIN deleted_comments dc ON dc.id=cl.comment_id) AS likes_on_deleted_comments,
        (SELECT count(*)::int FROM interactions WHERE user_id=$1) AS interactions,
        (SELECT count(*)::int FROM saves WHERE user_id=$1) AS saves,
        (SELECT count(*)::int FROM reports WHERE user_id=$1) AS reports,
        (SELECT count(*)::int FROM watch_history WHERE user_id=$1) AS watch_history,
        (SELECT count(*)::int FROM telemetry WHERE user_id=$1) AS telemetry
    `, [id])
    const counts = countsResult.rows[0]

    await executor.query(`WITH reaction_deltas AS (
      SELECT video_id,count(*) FILTER (WHERE interaction='liked')::int AS likes,
        count(*) FILTER (WHERE interaction='disliked')::int AS dislikes
      FROM interactions WHERE user_id=$1 GROUP BY video_id
    )
    UPDATE videos v SET stats_likes_count=GREATEST(0,v.stats_likes_count-d.likes),
      stats_dislikes_count=GREATEST(0,v.stats_dislikes_count-d.dislikes),updated_at=now()
    FROM reaction_deltas d WHERE v.id=d.video_id`, [id])

    await executor.query(`WITH RECURSIVE deleted_comments(id,video_id,parent_id) AS (
      SELECT id,video_id,parent_id FROM comments WHERE user_id=$1
      UNION SELECT child.id,child.video_id,child.parent_id FROM comments child JOIN deleted_comments parent ON child.parent_id=parent.id
    ), comment_deltas AS (SELECT video_id,count(*)::int AS removed FROM deleted_comments GROUP BY video_id)
    UPDATE videos v SET stats_comments_count=GREATEST(0,v.stats_comments_count-d.removed),updated_at=now()
    FROM comment_deltas d WHERE v.id=d.video_id`, [id])

    await executor.query(`WITH RECURSIVE deleted_comments(id) AS (
      SELECT id FROM comments WHERE user_id=$1
      UNION SELECT child.id FROM comments child JOIN deleted_comments parent ON child.parent_id=parent.id
    ), likes_to_remove AS (
      SELECT cl.comment_id,count(*)::int AS removed FROM comment_likes cl
      WHERE cl.user_id=$1 AND cl.liked IS DISTINCT FROM false AND NOT EXISTS (SELECT 1 FROM deleted_comments dc WHERE dc.id=cl.comment_id)
      GROUP BY cl.comment_id
    ) UPDATE comments c SET likes=GREATEST(0,c.likes-l.removed),updated_at=now()
      FROM likes_to_remove l WHERE c.id=l.comment_id`, [id])

    await executor.query(`WITH RECURSIVE deleted_comments(id,parent_id) AS (
      SELECT id,parent_id FROM comments WHERE user_id=$1
      UNION SELECT child.id,child.parent_id FROM comments child JOIN deleted_comments parent ON child.parent_id=parent.id
    ), deleted_ids AS (SELECT id FROM deleted_comments), reply_deltas AS (
      SELECT parent_id,count(*)::int AS removed FROM deleted_comments d
      WHERE parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM deleted_ids x WHERE x.id=d.parent_id)
      GROUP BY parent_id
    ) UPDATE comments p SET reply_count=GREATEST(0,p.reply_count-r.removed),updated_at=now()
      FROM reply_deltas r WHERE p.id=r.parent_id`, [id])

    const { rows } = await executor.query(`DELETE FROM "user" WHERE id=$1 RETURNING id`, [id])
    return rows[0] ? { deleted: true, userId: String(rows[0].id), affected: {
      comments: counts.comments, commentLikes: counts.user_comment_likes,
      likesOnDeletedComments: counts.likes_on_deleted_comments, interactions: counts.interactions,
      saves: counts.saves, reports: counts.reports, watchHistory: counts.watch_history, telemetry: counts.telemetry,
    } } : { deleted: false, userId: id, affected: null }
  })
}
