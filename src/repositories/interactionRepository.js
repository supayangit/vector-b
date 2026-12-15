import { getPool, withTransaction } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { db, idString, mapDbError, pageOptions } from './contentRepositoryUtils.js'

const cols=`id AS "_id",user_id AS "userId",video_id AS "videoId",interaction,saved,created_at AS "createdAt",updated_at AS "updatedAt"`
const serialize=(r)=>r&&({...r,_id:String(r._id),userId:String(r.userId),videoId:String(r.videoId)})
const normalizeReaction=(v)=>v==='liked'||v==='disliked'?v:null
export const findInteraction=async(userId,videoId,executor)=>{const {rows}=await db(executor).query(`SELECT ${cols} FROM interactions WHERE user_id=$1 AND video_id=$2 LIMIT 1`,[idString(userId,'userId'),idString(videoId,'videoId')]);return serialize(rows[0])}
export const listInteractions=async({userId,interaction}={},executor)=>{
  const values=[];const where=[];if(userId){values.push(idString(userId,'userId'));where.push(`user_id=$${values.length}`)}
  if(interaction!==undefined){values.push(normalizeReaction(interaction));where.push(`interaction IS NOT DISTINCT FROM $${values.length}`)}
  const {rows}=await db(executor).query(`SELECT ${cols} FROM interactions${where.length?` WHERE ${where.join(' AND ')}`:''} ORDER BY updated_at DESC,id DESC`,values);return rows.map(serialize)
}
export const countInteractions=async({userId,interaction}={},executor)=>{
  const values=[];const where=[];if(userId){values.push(idString(userId,'userId'));where.push(`user_id=$${values.length}`)}
  if(interaction!==undefined){values.push(normalizeReaction(interaction));where.push(`interaction IS NOT DISTINCT FROM $${values.length}`)}
  const {rows}=await db(executor).query(`SELECT count(*)::int AS count FROM interactions${where.length?` WHERE ${where.join(' AND ')}`:''}`,values);return rows[0].count
}
export const upsertInteraction=async({userId,videoId,interaction,saved}={},executor)=>{
  if(!executor)return withTransaction((client)=>upsertInteraction({userId,videoId,interaction,saved},client))
  return mapDbError(async()=>{
    const uid=idString(userId,'userId'),vid=idString(videoId,'videoId'),reaction=normalizeReaction(interaction)
    await db(executor).query('SELECT pg_advisory_xact_lock(hashtextextended($1 || chr(31) || $2,0))',[uid,vid])
    const old=await findInteraction(uid,vid,executor);const before=old?.interaction||null
    const {rows}=await db(executor).query(`INSERT INTO interactions(id,user_id,video_id,interaction,saved) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(user_id,video_id) DO UPDATE SET interaction=EXCLUDED.interaction,saved=COALESCE($6,interactions.saved),updated_at=now()
      RETURNING ${cols}`,[generateId(),uid,vid,reaction,Boolean(saved),saved===undefined?null:Boolean(saved)])
    const delta=(name)=>Number(before===name? -1:0)+Number(reaction===name?1:0)
    const likes=delta('liked'),dislikes=delta('disliked')
    if(likes)await db(executor).query('UPDATE videos SET stats_likes_count=GREATEST(0,stats_likes_count+$2),updated_at=now() WHERE id=$1',[vid,likes])
    if(dislikes)await db(executor).query('UPDATE videos SET stats_dislikes_count=GREATEST(0,stats_dislikes_count+$2),updated_at=now() WHERE id=$1',[vid,dislikes])
    return serialize(rows[0])
  })
}
export const getInteractionState=async(videoId,userId,executor)=>{
  const vid=idString(videoId,'videoId'),uid=idString(userId,'userId')
  const {rows}=await db(executor).query(`SELECT i.interaction,i.saved,
    EXISTS(SELECT 1 FROM saves s WHERE s.video_id=$1 AND s.user_id=$2) AS "hasSave",
    EXISTS(SELECT 1 FROM reports r WHERE r.video_id=$1 AND r.user_id=$2) AS reported,
    EXISTS(SELECT 1 FROM comments c WHERE c.video_id=$1 AND c.user_id=$2) AS commented
    FROM (SELECT 1) x LEFT JOIN interactions i ON i.video_id=$1 AND i.user_id=$2`,[vid,uid])
  const r=rows[0];return {liked:r.interaction==='liked',disliked:r.interaction==='disliked',saved:Boolean(r.hasSave||r.saved),reaction:r.interaction||null,reported:Boolean(r.reported),commented:Boolean(r.commented)}
}
export const listInteractionVideos=async({userId,interaction='liked',page=1,limit=48}={},executor)=>{
  const p=pageOptions({page,limit},200);const values=[];let where=''
  if(userId){values.push(idString(userId,'userId'));where=` WHERE i.user_id=$${values.length}`}
  values.push(normalizeReaction(interaction));where+=`${where?' AND':' WHERE'} i.interaction=$${values.length}`
  const count=await db(executor).query(`SELECT count(*)::int AS count FROM interactions i${where}`,values)
  values.push(p.limit,p.skip)
  const {rows}=await db(executor).query(`SELECT i.video_id AS "videoId" FROM interactions i JOIN videos v ON v.id=i.video_id${where} AND v.status='published' ORDER BY i.updated_at DESC,i.id DESC LIMIT $${values.length-1} OFFSET $${values.length}`,[...values.slice(0,-2),p.limit,p.skip])
  return {videoIds:rows.map((r)=>String(r.videoId)),total:count.rows[0].count,page:p.page,limit:p.limit}
}
