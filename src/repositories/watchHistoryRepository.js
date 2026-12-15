import { getPool } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { db, idString, mapDbError, pageOptions } from './contentRepositoryUtils.js'
import { listVideosByIds } from './videoRepository.js'

const cols=`id AS "_id",user_id AS "userId",video_id AS "videoId",progress,duration,watched_at AS "watchedAt",completed,created_at AS "createdAt",updated_at AS "updatedAt"`
const serialize=(r)=>r&&({...r,_id:String(r._id),userId:String(r.userId),videoId:String(r.videoId),progress:Number(r.progress),duration:Number(r.duration)})
const finiteNonnegative=(value)=>{const n=Number(value);return Number.isFinite(n)?Math.max(0,n):0}
export const findWatchHistoryEntry=async(userId,videoId,executor)=>{const {rows}=await db(executor).query(`SELECT ${cols} FROM watch_history WHERE user_id=$1 AND video_id=$2 LIMIT 1`,[idString(userId,'userId'),idString(videoId,'videoId')]);return serialize(rows[0])}
export const listWatchHistory=async({userId,limit=100,order='recent'}={},executor)=>{
  const p=pageOptions({limit},500);const values=[];let where='';if(userId){values.push(idString(userId,'userId'));where=` WHERE user_id=$1`}
  const sort=order==='oldest'?'watched_at ASC,id ASC':'watched_at DESC,id DESC'
  const {rows}=await db(executor).query(`SELECT ${cols} FROM watch_history${where} ORDER BY ${sort} LIMIT $${values.length+1}`,[...values,p.limit]);return rows.map(serialize)
}
export const listWatchHistoryForUser=async({userId,page=1,limit=48,skip}={},executor)=>{
  const p=pageOptions({page,limit,skip},200);const uid=idString(userId,'userId')
  const count=await db(executor).query('SELECT count(*)::int AS count FROM watch_history WHERE user_id=$1',[uid])
  const {rows}=await db(executor).query(`SELECT ${cols} FROM watch_history WHERE user_id=$1 ORDER BY watched_at DESC,id DESC LIMIT $2 OFFSET $3`,[uid,p.limit,p.skip])
  return {items:rows.map(serialize),total:count.rows[0].count,page:p.page,limit:p.limit}
}
export const upsertWatchHistory=async({userId,videoId,progress=0,duration=0,completed=false,watchedAt=new Date()}={},executor)=>mapDbError(async()=>{
  const uid=idString(userId,'userId'),vid=idString(videoId,'videoId'),durationValue=finiteNonnegative(duration),progressValue=finiteNonnegative(progress)
  const resolvedProgress=completed&&durationValue>0?Math.min(progressValue,durationValue):Math.min(progressValue,durationValue||progressValue||0)
  const {rows}=await db(executor).query(`INSERT INTO watch_history(id,user_id,video_id,progress,duration,completed,watched_at) VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(user_id,video_id) DO UPDATE SET progress=EXCLUDED.progress,duration=EXCLUDED.duration,completed=EXCLUDED.completed,watched_at=EXCLUDED.watched_at,updated_at=now()
    RETURNING ${cols}`,[generateId(),uid,vid,resolvedProgress,durationValue,Boolean(completed),watchedAt])
  return serialize(rows[0])
})
export const countWatchHistory=async({userId,videoId}={},executor)=>{const where=[],values=[];if(userId){values.push(idString(userId,'userId'));where.push(`user_id=$${values.length}`)}if(videoId){values.push(idString(videoId,'videoId'));where.push(`video_id=$${values.length}`)}const {rows}=await db(executor).query(`SELECT count(*)::int AS count FROM watch_history${where.length?` WHERE ${where.join(' AND ')}`:''}`,values);return rows[0].count}
export const listWatchHistoryVideosForUser=async({userId,page=1,limit=48}={},executor)=>{
  const history=await listWatchHistoryForUser({userId,page,limit},executor)
  const videos=await listVideosByIds(history.items.map((item)=>item.videoId),{publishedOnly:true},executor)
  const map=new Map(videos.map((video)=>[video._id,video]))
  return {...history,items:history.items.map((item)=>({video:map.get(item.videoId)||null,watchHistory:item})).filter((item)=>item.video)}
}
export const listRecentWatchers=async({videoId,limit=25}={},executor)=>{
  const p=pageOptions({limit},200);const {rows}=await db(executor).query('SELECT user_id AS "userId",watched_at AS "watchedAt" FROM watch_history WHERE video_id=$1 ORDER BY watched_at DESC,id DESC LIMIT $2',[idString(videoId,'videoId'),p.limit]);return rows.map((r)=>({...r,userId:String(r.userId)}))
}
export const deleteWatchHistory=async({userId,videoId}={},executor)=>{const where=[],values=[];if(userId){values.push(idString(userId,'userId'));where.push(`user_id=$${values.length}`)}if(videoId){values.push(idString(videoId,'videoId'));where.push(`video_id=$${values.length}`)}if(!where.length)return 0;const {rowCount}=await db(executor).query(`DELETE FROM watch_history WHERE ${where.join(' AND ')}`,values);return rowCount}
export const getCategoryVelocity=async(since,executor)=>{
  const {rows}=await db(executor).query(`
    SELECT vc.category_id AS "_id", count(*)::int AS recent_view_count
    FROM watch_history wh
    JOIN videos v ON v.id = wh.video_id
    JOIN video_categories vc ON vc.video_id = v.id
    WHERE wh.watched_at >= $1
    GROUP BY vc.category_id
  `, [since])
  const velocityByCategoryId = new Map()
  for (const row of rows) velocityByCategoryId.set(String(row._id), row.recent_view_count)
  const {rows: categoryRows} = await db(executor).query(`
    SELECT c.id AS "_id", c.name, c.slug, c.usage_count AS "usageCount", c.is_active AS "isActive",
           c.priority_index AS "priorityIndex", c.is_sticky AS "isSticky", c.created_at AS "createdAt", c.updated_at AS "updatedAt"
    FROM categories c
    WHERE c.is_active = true
    ORDER BY c.is_sticky DESC, c.priority_index DESC, c.usage_count DESC, c.id
  `)
  return categoryRows.map((category) => ({
    id: String(category._id),
    name: category.name,
    slug: category.slug,
    usageCount: category.usageCount,
    isActive: category.isActive,
    isSticky: category.isSticky === true,
    priorityIndex: Number(category.priorityIndex),
    recentViewCount: velocityByCategoryId.get(String(category._id)) || 0,
  }))
}
