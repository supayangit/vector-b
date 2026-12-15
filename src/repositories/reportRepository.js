import { getPool } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { REPORT_REASON_SET } from '../config/reportReasons.js'
import { db, idString, mapDbError, pageOptions, requiredText } from './contentRepositoryUtils.js'

const statuses=new Set(['pending','reviewed','dismissed'])
const cols=`r.id AS "_id",r.user_id AS "userId",r.video_id AS "videoId",r.reason,r.description,r.reviewed_by AS "reviewedBy",r.admin_note AS "adminNote",r.status,r.created_at AS "createdAt",r.updated_at AS "updatedAt",
  CASE WHEN v.id IS NULL THEN NULL ELSE jsonb_build_object('_id',v.id,'title',v.title,'slug',v.slug,'thumbnailUrl',v.thumbnail_url) END AS "video",
  CASE WHEN reporter.id IS NULL THEN NULL ELSE jsonb_build_object('id',reporter.id,'name',reporter.name,'email',reporter.email,'image',reporter.image) END AS "user",
  CASE WHEN reviewer.id IS NULL THEN NULL ELSE jsonb_build_object('id',reviewer.id,'name',reviewer.name,'email',reviewer.email,'image',reviewer.image) END AS "reviewer"`
const joins=`FROM reports r LEFT JOIN videos v ON v.id=r.video_id LEFT JOIN "user" reporter ON reporter.id=r.user_id LEFT JOIN "user" reviewer ON reviewer.id=r.reviewed_by`
const serialize=(r)=>r&&({...r,_id:String(r._id),userId:String(r.userId),videoId:String(r.videoId),reviewedBy:r.reviewedBy==null?null:String(r.reviewedBy)})
export const findReport=async(userId,videoId,executor)=>{const {rows}=await db(executor).query(`SELECT ${cols} ${joins} WHERE r.user_id=$1 AND r.video_id=$2 LIMIT 1`,[idString(userId,'userId'),idString(videoId,'videoId')]);return serialize(rows[0])}
export const getReportById=async(id,executor)=>{const {rows}=await db(executor).query(`SELECT ${cols} ${joins} WHERE r.id=$1 LIMIT 1`,[idString(id,'reportId')]);return serialize(rows[0])}
export const createReport=async({id,userId,videoId,reason,description=''}={},executor)=>mapDbError(async()=>{
  const normalizedReason=String(reason||'').trim();if(!REPORT_REASON_SET.has(normalizedReason))throw Object.assign(new Error('InvalidReportReason'),{statusCode:400,name:'ValidationError'})
  const {rows}=await db(executor).query('INSERT INTO reports(id,user_id,video_id,reason,description) VALUES($1,$2,$3,$4,$5) RETURNING id',[id?idString(id):generateId(),idString(userId,'userId'),idString(videoId,'videoId'),normalizedReason,String(description||'').trim()])
  return getReportById(rows[0].id,executor)
})
export const countReports=async({statuses:filterStatuses,activeOnly=false,userId,videoId}={},executor)=>{
  const conditions=[],values=[]
  if(activeOnly)conditions.push("status NOT IN ('reviewed','dismissed')")
  if(Array.isArray(filterStatuses)&&filterStatuses.length){for(const s of filterStatuses)if(!statuses.has(s))throw Object.assign(new Error('InvalidReportStatusFilter'),{statusCode:400});values.push(filterStatuses);conditions.push(`status=ANY($${values.length}::text[])`)}
  if(userId){values.push(idString(userId,'userId'));conditions.push(`user_id=$${values.length}`)}if(videoId){values.push(idString(videoId,'videoId'));conditions.push(`video_id=$${values.length}`)}
  const {rows}=await db(executor).query(`SELECT count(*)::int AS count FROM reports${conditions.length?` WHERE ${conditions.join(' AND ')}`:''}`,values);return rows[0].count
}
export const listAdminReports=async({statuses:filterStatuses,activeOnly=true,page=1,limit=20}={},executor)=>{
  const p=pageOptions({page,limit},100),conditions=[],values=[]
  if(activeOnly)conditions.push("r.status NOT IN ('reviewed','dismissed')")
  if(Array.isArray(filterStatuses)&&filterStatuses.length){for(const s of filterStatuses)if(!statuses.has(s))throw Object.assign(new Error('InvalidReportStatusFilter'),{statusCode:400});values.push(filterStatuses);conditions.push(`r.status=ANY($${values.length}::text[])`)}
  const where=conditions.length?` WHERE ${conditions.join(' AND ')}`:''
  const total=await db(executor).query(`SELECT count(*)::int AS count FROM reports r${where}`,values)
  const {rows}=await db(executor).query(`SELECT ${cols} ${joins}${where} ORDER BY r.created_at DESC,r.id DESC LIMIT $${values.length+1} OFFSET $${values.length+2}`,[...values,p.limit,p.skip])
  return {reports:rows.map(serialize),total:total.rows[0].count,page:p.page,limit:p.limit}
}
export const updateReportReview=async({reportId,status,adminNote='',reviewedBy}={},executor)=>mapDbError(async()=>{
  if(!['reviewed','dismissed'].includes(status))throw Object.assign(new Error('InvalidReportStatus'),{statusCode:400,name:'ValidationError'})
  const {rows}=await db(executor).query('UPDATE reports SET status=$2,admin_note=$3,reviewed_by=$4,updated_at=now() WHERE id=$1 RETURNING id',[idString(reportId,'reportId'),status,String(adminNote||'').trim(),idString(reviewedBy,'reviewedBy')])
  return rows[0]?getReportById(rows[0].id,executor):null
})
export const deleteReport=async(id,{allowPending=false}={},executor)=>{
  const report=await getReportById(id,executor);if(!report)return null
  if(!allowPending&&!['reviewed','dismissed'].includes(report.status))throw Object.assign(new Error('PendingReportCannotBeDeleted'),{statusCode:400})
  await db(executor).query('DELETE FROM reports WHERE id=$1',[idString(id,'reportId')]);return report
}
