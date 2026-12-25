import { generateId } from '../utils/id.js'
import { db, idString, mapDbError, pageOptions } from './contentRepositoryUtils.js'

const statuses = new Set(['pending', 'reviewed', 'dismissed'])
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const reportCols = `nr.id AS "_id",nr.user_id AS "userId",nr.quote_id AS "quoteId",nr.reason,
  nr.reviewed_by AS "reviewedBy",nr.admin_note AS "adminNote",nr.status,nr.created_at AS "createdAt",nr.updated_at AS "updatedAt",
  CASE WHEN q.id IS NULL THEN NULL ELSE jsonb_build_object('id',q.id,'_id',q.id,'slug',q.slug,'headline',q.headline) END AS quote,
  CASE WHEN reporter.id IS NULL THEN NULL ELSE jsonb_build_object('id',reporter.id,'name',reporter.name,'email',reporter.email,'image',reporter.image) END AS "user",
  CASE WHEN reviewer.id IS NULL THEN NULL ELSE jsonb_build_object('id',reviewer.id,'name',reviewer.name,'email',reviewer.email,'image',reviewer.image) END AS reviewer`
const joins = `FROM news_reports nr LEFT JOIN quotes q ON q.id=nr.quote_id
  LEFT JOIN "user" reporter ON reporter.id=nr.user_id LEFT JOIN "user" reviewer ON reviewer.id=nr.reviewed_by`
const serialize = (row) => row && ({ ...row, _id: String(row._id), userId: String(row.userId), quoteId: String(row.quoteId), reviewedBy: row.reviewedBy == null ? null : String(row.reviewedBy) })
const validateQuoteId = (quoteId) => {
  if (typeof quoteId !== 'string' || !uuidPattern.test(quoteId)) throw Object.assign(new Error('InvalidQuoteId'), { statusCode: 400 })
  return quoteId
}

export const hasNewsReport = async (userId, quoteId, executor) => {
  const { rows } = await db(executor).query('SELECT EXISTS(SELECT 1 FROM news_reports WHERE user_id=$1 AND quote_id=$2::uuid) AS "hasReported"', [idString(userId, 'userId'), validateQuoteId(quoteId)])
  return Boolean(rows[0]?.hasReported)
}

export const createNewsReport = async ({ userId, quoteId, reason } = {}, executor) => mapDbError(async () => {
  const uid = idString(userId, 'userId')
  const qid = validateQuoteId(quoteId)
  const exists = await db(executor).query('SELECT 1 FROM quotes WHERE id=$1::uuid', [qid])
  if (!exists.rowCount) return null
  const { rows } = await db(executor).query(
    `INSERT INTO news_reports(id,user_id,quote_id,reason) VALUES($1,$2,$3::uuid,$4) RETURNING id`,
    [generateId(), uid, qid, reason]
  )
  return getNewsReportById(rows[0].id, executor)
})

export const getNewsReportById = async (id, executor) => {
  const { rows } = await db(executor).query(`SELECT ${reportCols} ${joins} WHERE nr.id=$1 LIMIT 1`, [idString(id, 'reportId')])
  return serialize(rows[0])
}

export const listAdminNewsReports = async ({ statuses: filterStatuses, activeOnly = true, page = 1, limit = 20 } = {}, executor) => {
  const p = pageOptions({ page, limit }, 100)
  const conditions = []
  const values = []
  if (activeOnly) conditions.push("nr.status NOT IN ('reviewed','dismissed')")
  if (Array.isArray(filterStatuses) && filterStatuses.length) {
    for (const status of filterStatuses) if (!statuses.has(status)) throw Object.assign(new Error('InvalidReportStatusFilter'), { statusCode: 400 })
    values.push(filterStatuses)
    conditions.push(`nr.status=ANY($${values.length}::text[])`)
  }
  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''
  const total = await db(executor).query(`SELECT count(*)::int AS count FROM news_reports nr${where}`, values)
  const { rows } = await db(executor).query(
    `SELECT ${reportCols} ${joins}${where} ORDER BY nr.created_at DESC,nr.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, p.limit, p.skip]
  )
  return { reports: rows.map(serialize), total: total.rows[0].count, page: p.page, limit: p.limit }
}

export const listAdminAllReports = async ({ statuses: filterStatuses, activeOnly = true, page = 1, limit = 20 } = {}, executor) => {
  const p = pageOptions({ page, limit }, 100)
  const conditions = []
  const values = []
  if (activeOnly) conditions.push("combined.status NOT IN ('reviewed','dismissed')")
  if (Array.isArray(filterStatuses) && filterStatuses.length) {
    for (const status of filterStatuses) if (!statuses.has(status)) throw Object.assign(new Error('InvalidReportStatusFilter'), { statusCode: 400 })
    values.push(filterStatuses)
    conditions.push(`combined.status=ANY($${values.length}::text[])`)
  }
  const cte = `WITH combined AS (
    SELECT 'video'::text AS "contentType",r.id,r.user_id AS "userId",r.video_id AS "contentId",r.reason,r.description,
      r.reviewed_by AS "reviewedBy",r.admin_note AS "adminNote",r.status,r.created_at AS "createdAt",r.updated_at AS "updatedAt",
      jsonb_build_object('_id',v.id,'title',v.title,'slug',v.slug,'thumbnailUrl',v.thumbnail_url) AS target
    FROM reports r JOIN videos v ON v.id=r.video_id
    UNION ALL
    SELECT 'news'::text,nr.id,nr.user_id,nr.quote_id::text,nr.reason,''::text,nr.reviewed_by,nr.admin_note,nr.status,nr.created_at,nr.updated_at,
      jsonb_build_object('id',q.id,'_id',q.id,'slug',q.slug,'headline',q.headline) AS target
    FROM news_reports nr JOIN quotes q ON q.id=nr.quote_id
  )`
  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''
  const total = await db(executor).query(`${cte} SELECT count(*)::int AS count FROM combined${where}`, values)
  const { rows } = await db(executor).query(
    `${cte} SELECT combined.*,jsonb_build_object('id',reporter.id,'name',reporter.name,'email',reporter.email,'image',reporter.image) AS "user",
      CASE WHEN reviewer.id IS NULL THEN NULL ELSE jsonb_build_object('id',reviewer.id,'name',reviewer.name,'email',reviewer.email,'image',reviewer.image) END AS reviewer
      FROM combined LEFT JOIN "user" reporter ON reporter.id=combined."userId" LEFT JOIN "user" reviewer ON reviewer.id=combined."reviewedBy"${where}
      ORDER BY combined."createdAt" DESC,combined.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, p.limit, p.skip]
  )
  const reports = rows.map((row) => {
    const { target, contentId, ...rest } = row
    return row.contentType === 'news'
      ? { ...rest, _id: String(row.id), quoteId: target, contentType: 'news' }
      : { ...rest, _id: String(row.id), videoId: target, contentType: 'video' }
  })
  return { reports, total: total.rows[0].count, page: p.page, limit: p.limit }
}

export const updateNewsReportReview = async ({ reportId, status, adminNote = '', reviewedBy } = {}, executor) => mapDbError(async () => {
  if (!['reviewed', 'dismissed'].includes(status)) throw Object.assign(new Error('InvalidReportStatus'), { statusCode: 400 })
  const { rows } = await db(executor).query(
    'UPDATE news_reports SET status=$2,admin_note=$3,reviewed_by=$4,updated_at=now() WHERE id=$1 RETURNING id',
    [idString(reportId, 'reportId'), status, String(adminNote || '').trim(), idString(reviewedBy, 'reviewedBy')]
  )
  return rows[0] ? getNewsReportById(rows[0].id, executor) : null
})

export const deleteNewsReport = async (reportId, executor) => {
  const report = await getNewsReportById(reportId, executor)
  if (!report) return null
  if (!['reviewed', 'dismissed'].includes(report.status)) throw Object.assign(new Error('PendingReportCannotBeDeleted'), { statusCode: 409 })
  await db(executor).query('DELETE FROM news_reports WHERE id=$1', [idString(reportId, 'reportId')])
  return report
}
