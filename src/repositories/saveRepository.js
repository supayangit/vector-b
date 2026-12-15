import { getPool, withTransaction } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { db, idString, mapDbError, pageOptions } from './contentRepositoryUtils.js'
import { listVideosByIds } from './videoRepository.js'

const cols=`id AS "_id",user_id AS "userId",video_id AS "videoId",created_at AS "createdAt",updated_at AS "updatedAt"`
const serialize=(r)=>r&&({...r,_id:String(r._id),userId:String(r.userId),videoId:String(r.videoId)})
export const findSave=async(userId,videoId,executor)=>{const {rows}=await db(executor).query(`SELECT ${cols} FROM saves WHERE user_id=$1 AND video_id=$2 LIMIT 1`,[idString(userId,'userId'),idString(videoId,'videoId')]);return serialize(rows[0])}
export const hasSave=async(userId,videoId,executor)=>Boolean(await findSave(userId,videoId,executor))
export const upsertSave=async({userId,videoId}={},executor)=>mapDbError(async()=>{
  if(!executor)return withTransaction((client)=>upsertSave({userId,videoId},client))
  const {rows}=await db(executor).query(`INSERT INTO saves(id,user_id,video_id) VALUES($1,$2,$3) ON CONFLICT(user_id,video_id) DO UPDATE SET updated_at=now() RETURNING ${cols}`,[generateId(),idString(userId,'userId'),idString(videoId,'videoId')]);return serialize(rows[0])
})
export const deleteSave=async(userId,videoId,executor)=>{const {rowCount}=await db(executor).query('DELETE FROM saves WHERE user_id=$1 AND video_id=$2',[idString(userId,'userId'),idString(videoId,'videoId')]);return rowCount}
export const countSaves=async({userId,videoId}={},executor)=>{const conditions=[];const values=[];if(userId){values.push(idString(userId,'userId'));conditions.push(`user_id=$${values.length}`)}if(videoId){values.push(idString(videoId,'videoId'));conditions.push(`video_id=$${values.length}`)}const {rows}=await db(executor).query(`SELECT count(*)::int AS count FROM saves${conditions.length?` WHERE ${conditions.join(' AND ')}`:''}`,values);return rows[0].count}
export const listSavesForUser=async({userId,page=1,limit=48,skip}={},executor)=>{
  const p=pageOptions({page,limit,skip},200);const uid=idString(userId,'userId')
  const count=await db(executor).query('SELECT count(*)::int AS count FROM saves WHERE user_id=$1',[uid])
  const {rows}=await db(executor).query(`SELECT ${cols} FROM saves WHERE user_id=$1 ORDER BY updated_at DESC,id DESC LIMIT $2 OFFSET $3`,[uid,p.limit,p.skip])
  return {saves:rows.map(serialize),total:count.rows[0].count,page:p.page,limit:p.limit}
}
export const listSavedVideosForUser=async({userId,page=1,limit=48,skip}={},executor)=>{
  const result=await listSavesForUser({userId,page,limit,skip},executor)
  const videos=await listVideosByIds(result.saves.map((s)=>s.videoId),{publishedOnly:true},executor)
  const byId=new Map(videos.map((v)=>[v._id,v]))
  return {videos:result.saves.map((s)=>byId.get(s.videoId)).filter(Boolean),totalItems:result.total,page:result.page,limit:result.limit}
}
