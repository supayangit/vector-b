import { getPool } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { withDatabaseErrorMapping } from '../db/errors.js'

const db = (executor) => executor || getPool()
const serialize = (r) => {
  if (!r) return r
  const row = { id: String(r.id), _id: String(r.id), actorId: String(r.actorId), actorType: r.actorType, action: r.action, entityType: r.entityType, entityId: r.entityId, metadata: r.metadata, createdAt: r.createdAt }
  if (Object.hasOwn(r, 'actorName')) row.actor = { id: String(r.actorId), _id: String(r.actorId), name: r.actorName, email: r.actorEmail, role: r.actorRole, image: r.actorImage }
  return row
}
const cols = `a.id,a.actor_user_id AS "actorId",a.actor_type AS "actorType",a.action,a.entity_type AS "entityType",a.entity_id AS "entityId",a.metadata,a.created_at AS "createdAt",u.name AS "actorName",u.email AS "actorEmail",u.role AS "actorRole",u.image AS "actorImage"`
export const createAdminActivity = async (data = {}, executor) => withDatabaseErrorMapping(async () => {
  const { actorId, actorType, action, entityType, entityId, metadata = {}, createdAt = new Date() } = data
  if (!/^[0-9a-f]{24}$/i.test(String(actorId || '')) || !/^[0-9a-f]{24}$/i.test(String(entityId || '')) || !['user','admin'].includes(actorType) || !action || !entityType) throw Object.assign(new Error('Invalid activity payload'), { statusCode: 400, name: 'ValidationError' })
  const { rows } = await db(executor).query(`INSERT INTO admin_activities(id,actor_user_id,actor_type,action,entity_type,entity_id,metadata,created_at) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8) RETURNING id,actor_user_id AS "actorId",actor_type AS "actorType",action,entity_type AS "entityType",entity_id AS "entityId",metadata,created_at AS "createdAt"`, [generateId(),String(actorId),actorType,String(action),String(entityType),String(entityId),JSON.stringify(metadata),createdAt])
  return serialize(rows[0])
})
export const deleteAdminActivities = async (ids = [], executor) => {
  const values = [...new Set(ids.map(String))]
  if (!values.length) return { deletedCount: 0 }
  const { rowCount } = await db(executor).query('DELETE FROM admin_activities WHERE id=ANY($1::text[])', [values])
  return { deletedCount: rowCount }
}
export const listAdminActivities = async ({ type = 'all', page = 1, limit = 20, search = '', month = '' } = {}, executor) => {
  const safePage = Math.max(1, Number(page) || 1), safeLimit = Math.min(100, Math.max(1, Number(limit) || 20))
  const clauses = [], args = []
  if (type === 'user' || type === 'admin') { args.push(type); clauses.push(`a.actor_type=$${args.length}`) }
  if (month && /^\d{4}-\d{2}$/.test(month)) { const [y,m]=month.split('-').map(Number); args.push(new Date(y,m-1,1),new Date(y,m,1)); clauses.push(`a.created_at >= $${args.length-1} AND a.created_at < $${args.length}`) }
  if (typeof search === 'string' && search.trim()) { const term=search.trim(); args.push(`%${term.replace(/[\\%_]/g,'\\$&')}%`); const p=args.length; const idMatch=/^[0-9a-f]{24}$/i.test(term) ? ` OR a.actor_user_id=$${p+1} OR a.entity_id=$${p+1}` : ''; if(idMatch) args.push(term); clauses.push(`(a.action ILIKE $${p} OR a.metadata->>'title' ILIKE $${p} OR a.metadata->>'name' ILIKE $${p} OR a.metadata->>'text' ILIKE $${p}${idMatch})`) }
  const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''
  const pool = db(executor)
  const total = Number((await pool.query(`SELECT count(*)::int AS total FROM admin_activities a${where}`,args)).rows[0].total)
  const pageArgs = [...args,safeLimit,(safePage-1)*safeLimit]
  const { rows } = await pool.query(`SELECT ${cols} FROM admin_activities a LEFT JOIN "user" u ON u.id=a.actor_user_id${where} ORDER BY a.created_at DESC,a.id DESC LIMIT $${pageArgs.length-1} OFFSET $${pageArgs.length}`,pageArgs)
  return { activities: rows.map(serialize), total, page: safePage, limit: safeLimit }
}
export const countAdminActivities = async ({ type = 'all' } = {}, executor) => {
  const { rows } = await db(executor).query(`SELECT count(*)::int AS count FROM admin_activities${type === 'user' || type === 'admin' ? ' WHERE actor_type=$1' : ''}`, type === 'user' || type === 'admin' ? [type] : [])
  return rows[0].count
}
