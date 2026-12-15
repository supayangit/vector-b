import { getPool, withTransaction } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { db, idString, mapDbError, nonNegativeNumber, pageOptions, requiredText } from './contentRepositoryUtils.js'

const cols=`id AS "_id",video_id AS "videoId",user_id AS "userId",text,likes,parent_id AS "parentId",reply_count AS "replyCount",status,"is_reported" AS "isReported",created_at AS "createdAt",updated_at AS "updatedAt"`
const qualifiedCols=`c.id AS "_id",c.video_id AS "videoId",c.user_id AS "userId",c.text,c.likes,c.parent_id AS "parentId",c.reply_count AS "replyCount",c.status,c.is_reported AS "isReported",c.created_at AS "createdAt",c.updated_at AS "updatedAt"`
const serialize=(r)=>r&&({...r,_id:String(r._id),videoId:String(r.videoId),userId:String(r.userId),parentId:r.parentId==null?null:String(r.parentId)})
const statusValue=(status)=>{const v=status??'visible';if(!['visible','hidden'].includes(v))throw Object.assign(new Error('Invalid comment status'),{statusCode:400,name:'ValidationError'});return v}

export const createComment=async({id,videoId,userId,text,parentId=null,status='visible'}={},executor)=>mapDbError(async()=>{
  const {rows}=await db(executor).query(`INSERT INTO comments(id,video_id,user_id,text,parent_id,status) VALUES($1,$2,$3,$4,$5,$6) RETURNING ${cols}`,[id?idString(id):generateId(),idString(videoId,'videoId'),idString(userId,'userId'),requiredText(text,'text',{max:2000}),parentId==null?null:idString(parentId,'parentId'),statusValue(status)])
  return serialize(rows[0])
})
export const getCommentById=async(id,executor)=>{const {rows}=await db(executor).query(`SELECT ${cols} FROM comments WHERE id=$1 LIMIT 1`,[idString(id)]);return serialize(rows[0])}
export const listTopLevelComments=async({videoId,cursorCreatedAt,cursorId,limit=50,visibleOnly=true}={},executor)=>{
  const p=pageOptions({limit},200);const values=[idString(videoId,'videoId')];let where=`video_id=$1 AND parent_id IS NULL`
  if(visibleOnly)where+=' AND status=\'visible\''
  if(cursorCreatedAt&&cursorId){values.push(cursorCreatedAt,cursorId);where+=` AND (created_at<$${values.length-1} OR (created_at=$${values.length-1} AND id<$${values.length}))`}
  values.push(p.limit)
  const {rows}=await db(executor).query(`SELECT ${cols} FROM comments WHERE ${where} ORDER BY created_at DESC,id DESC LIMIT $${values.length}`,values)
  return rows.map(serialize)
}
export const listRepliesForParents=async({videoId,parentIds,visibleOnly=true}={},executor)=>{
  const ids=[...new Set((parentIds||[]).filter(Boolean).map(String))];if(!ids.length)return []
  const {rows}=await db(executor).query(`SELECT ${cols} FROM comments WHERE video_id=$1 AND parent_id=ANY($2::text[])${visibleOnly?" AND status='visible'":""} ORDER BY created_at DESC,id DESC`,[idString(videoId,'videoId'),ids])
  return rows.map(serialize)
}
export const listAdminComments=async({page=1,limit=20,videoId,search='',status='',reported,type='all',sort='newest'}={},executor)=>{
  const p=pageOptions({page,limit},100),values=[],where=[]
  if(videoId){values.push(idString(videoId,'videoId'));where.push(`c.video_id=$${values.length}`)}
  if(status){values.push(statusValue(status));where.push(`c.status=$${values.length}`)}
  if(reported==='reported')where.push('c.is_reported=true');else if(reported==='notReported'||reported==='notreported')where.push('c.is_reported=false')
  if(type==='parent')where.push('c.parent_id IS NULL');else if(type==='reply')where.push('c.parent_id IS NOT NULL')
  if(search){values.push(`%${String(search).trim().replace(/[\\%_]/g,'\\$&')}%`);where.push(`c.text ILIKE $${values.length} ESCAPE '\\'`)}
  const order={oldest:'c.created_at ASC,c.id ASC',mostLiked:'c.likes DESC,c.created_at DESC,c.id DESC',mostReplies:'c.reply_count DESC,c.created_at DESC,c.id DESC'}[sort]||'c.created_at DESC,c.id DESC'
  const clause=where.length?` WHERE ${where.join(' AND ')}`:''
  const total=await db(executor).query(`SELECT count(*)::int AS count FROM comments c${clause}`,values)
  const {rows}=await db(executor).query(`SELECT c.id AS "_id",c.text,c.likes,c.status,c.is_reported AS "isReported",c.parent_id AS "parentId",c.video_id AS "videoId",c.user_id AS "userId",c.created_at AS "createdAt",c.updated_at AS "updatedAt",c.reply_count AS "replyCount",
    jsonb_build_object('_id',v.id,'title',v.title,'slug',v.slug) AS video,
    jsonb_build_object('_id',u.id,'id',u.id,'name',u.name,'image',u.image,'role',u.role) AS "commentUser"
    FROM comments c JOIN videos v ON v.id=c.video_id LEFT JOIN "user" u ON u.id=c.user_id${clause} ORDER BY ${order} LIMIT $${values.length+1} OFFSET $${values.length+2}`,[...values,p.limit,p.skip])
  return {comments:rows.map((r)=>({...serialize(r),video:r.video,user:r.commentUser})),total:total.rows[0].count,page:p.page,limit:p.limit}
}
export const getAdminCommentThread=async(id,executor)=>{
  const requested=await db(executor).query(`SELECT ${qualifiedCols},jsonb_build_object('_id',v.id,'title',v.title,'slug',v.slug) AS video,
    jsonb_build_object('_id',u.id,'id',u.id,'name',u.name,'image',u.image,'role',u.role) AS "commentUser"
    FROM comments c JOIN videos v ON v.id=c.video_id LEFT JOIN "user" u ON u.id=c.user_id WHERE c.id=$1 LIMIT 1`,[idString(id,'commentId')])
  if(!requested.rows[0])return null
  const selected=serialize(requested.rows[0]);const rootId=selected.parentId||selected._id
  const root=await db(executor).query(`SELECT ${qualifiedCols},jsonb_build_object('_id',v.id,'title',v.title,'slug',v.slug) AS video,
    jsonb_build_object('_id',u.id,'id',u.id,'name',u.name,'image',u.image,'role',u.role) AS "commentUser"
    FROM comments c JOIN videos v ON v.id=c.video_id LEFT JOIN "user" u ON u.id=c.user_id WHERE c.id=$1 LIMIT 1`,[rootId])
  if(!root.rows[0])return null
  const replies=await db(executor).query(`SELECT ${qualifiedCols},jsonb_build_object('_id',v.id,'title',v.title,'slug',v.slug) AS video,
    jsonb_build_object('_id',u.id,'id',u.id,'name',u.name,'image',u.image,'role',u.role) AS "commentUser"
    FROM comments c JOIN videos v ON v.id=c.video_id LEFT JOIN "user" u ON u.id=c.user_id WHERE c.video_id=$1 AND c.parent_id=$2 ORDER BY c.created_at ASC,c.id ASC`,[selected.videoId,rootId])
  const asAdmin=(r)=>({...serialize(r),video:r.video,user:r.commentUser})
  return {...asAdmin(root.rows[0]),replies:replies.rows.map(asAdmin)}
}
export const listCommentsByVideoPage=async({videoId,parentId=null,status='visible',page=1,limit=20,skip}={},executor)=>{
  const p=pageOptions({page,limit,skip},100);const params=[idString(videoId,'videoId')];let where='video_id=$1'
  if(parentId===null)where+=' AND parent_id IS NULL';else{params.push(idString(parentId,'parentId'));where+=` AND parent_id=$${params.length}`}
  if(status){params.push(statusValue(status));where+=` AND status=$${params.length}`}
  const count=await db(executor).query(`SELECT count(*)::int AS count FROM comments WHERE ${where}`,params)
  const rows=await db(executor).query(`SELECT ${cols} FROM comments WHERE ${where} ORDER BY created_at DESC,id DESC LIMIT $${params.length+1} OFFSET $${params.length+2}`,[...params,p.limit,p.skip])
  return {items:rows.rows.map(serialize),total:count.rows[0].count,page:p.page,limit:p.limit}
}
export const countComments=async({videoId,userId,parentId,status}={},executor)=>{
  const parts=[],params=[]
  for(const [column,value] of [['video_id',videoId],['user_id',userId],['parent_id',parentId],['status',status]])if(value!==undefined){params.push(value===null?null:String(value));parts.push(`${column} IS NOT DISTINCT FROM $${params.length}`)}
  const {rows}=await db(executor).query(`SELECT count(*)::int AS count FROM comments${parts.length?` WHERE ${parts.join(' AND ')}`:''}`,params);return rows[0].count
}
export const incrementCommentCounter=async(id,counter,delta,executor)=>{
  const columns={likes:'likes',replyCount:'reply_count'};if(!columns[counter])throw Object.assign(new Error('Unsupported comment counter'),{statusCode:400,name:'ValidationError'})
  const n=Number(delta);if(!Number.isSafeInteger(n))throw Object.assign(new Error('Counter delta must be an integer'),{statusCode:400,name:'ValidationError'})
  const {rows}=await db(executor).query(`UPDATE comments SET ${columns[counter]}=GREATEST(0,${columns[counter]}+$2),updated_at=now() WHERE id=$1 RETURNING ${columns[counter]} AS value`,[idString(id),n]);return rows[0]?.value??null
}
export const updateComment=async(id,{text,status,isReported}={},executor)=>mapDbError(async()=>{
  const fields=[];const values=[idString(id)]
  if(text!==undefined){values.push(requiredText(text,'text',{max:2000}));fields.push(`text=$${values.length}`)}
  if(status!==undefined){values.push(statusValue(status));fields.push(`status=$${values.length}`)}
  if(isReported!==undefined){values.push(Boolean(isReported));fields.push(`is_reported=$${values.length}`)}
  if(fields.length)await db(executor).query(`UPDATE comments SET ${fields.join(',')},updated_at=now() WHERE id=$1`,values)
  return getCommentById(id,executor)
})
export const deleteCommentWithReplies=async(id,executor)=>{
  if(!executor)return withTransaction((client)=>deleteCommentWithReplies(id,client))
  return mapDbError(async()=>{
    const comment=await getCommentById(id,executor);if(!comment)return {comment:null,deletedCount:0}
    const counts=await db(executor).query(`WITH RECURSIVE descendants(id) AS (SELECT id FROM comments WHERE id=$1 UNION SELECT c.id FROM comments c JOIN descendants d ON c.parent_id=d.id) SELECT count(*)::int AS count,array_agg(id) AS ids FROM descendants`,[idString(id)])
    const deletedCount=counts.rows[0].count
    if(comment.parentId)await db(executor).query('UPDATE comments SET reply_count=GREATEST(0,reply_count-1),updated_at=now() WHERE id=$1',[comment.parentId])
    await db(executor).query('UPDATE videos SET stats_comments_count=GREATEST(0,stats_comments_count-$2),updated_at=now() WHERE id=$1',[comment.videoId,deletedCount])
    await db(executor).query('DELETE FROM comments WHERE id=$1',[idString(id)])
    return {comment,deletedCount,deletedCommentIds:counts.rows[0].ids||[],videoId:comment.videoId,userId:comment.userId,commentsCount:await countComments({videoId:comment.videoId},executor)}
  })
}
