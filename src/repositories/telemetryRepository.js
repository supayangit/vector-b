import { getPool } from '../config/pg.js'
import { TELEMETRY_RETENTION_DAYS } from '../config/env.js'
import { generateId } from '../utils/id.js'
import { db, idString, mapDbError, pageOptions } from './contentRepositoryUtils.js'

export const TELEMETRY_RESOLUTION_LADDER=['144p','240p','360p','480p','720p','1080p','1440p','2160p']
export const TELEMETRY_HEARTBEAT_INTERVAL_SECONDS=10
export const TELEMETRY_MAX_TRACKED_DURATION_SECONDS=24*60*60
export const TELEMETRY_MAX_HEARTBEAT_ELAPSED_SECONDS=30
const cols=`id AS "_id",video_id AS video,user_id AS "user",session_token AS "sessionToken",total_watch_time AS "totalWatchTime",buffering_events_count AS "bufferingEventsCount",max_resolution_reached AS "maxResolutionReached",heatmap_buckets AS "heatmapBuckets",device_type AS "deviceType",geo,session_started_at AS "sessionStartedAt",last_activity_at AS "lastActivityAt",created_at AS "createdAt",updated_at AS "updatedAt"`
const serialize=(r)=>r&&({...r,_id:String(r._id),video:String(r.video),user:r.user==null?null:String(r.user),totalWatchTime:Number(r.totalWatchTime),bufferingEventsCount:Number(r.bufferingEventsCount),heatmapBuckets:r.heatmapBuckets||{}})
const number=(value,field,{fallback=0,min=0,max=Number.MAX_SAFE_INTEGER}={})=>{const n=value==null?fallback:Number(value);if(!Number.isFinite(n)||n<min||n>max)throw Object.assign(new Error(`${field} is outside its supported range`),{statusCode:400,name:'ValidationError'});return n}
const geoValue=(value)=>value==null?null:{country:value.country??null,region:value.region??null}

export const findTelemetrySession=async(videoId,sessionToken,executor)=>{const {rows}=await db(executor).query(`SELECT ${cols} FROM telemetry WHERE video_id=$1 AND session_token=$2 LIMIT 1`,[idString(videoId,'videoId'),String(sessionToken).trim()]);return serialize(rows[0])}
export const upsertTelemetryHeartbeat=async({id,videoId,userId=null,sessionToken,currentTime,elapsed=0,bufferingEvents=0,deviceType='desktop',geo=null,resolution=null,now=new Date()}={},executor)=>mapDbError(async()=>{
  const video=idString(videoId,'videoId'),token=String(sessionToken??'').trim()
  if(!token||token.length>128)throw Object.assign(new Error('sessionToken must contain 1 to 128 characters'),{statusCode:400,name:'ValidationError'})
  const time=number(currentTime,'currentTime'),credited=number(elapsed,'elapsed',{max:TELEMETRY_MAX_HEARTBEAT_ELAPSED_SECONDS}),buffers=Math.floor(number(bufferingEvents,'bufferingEvents'))
  if(!['desktop','mobile','tablet'].includes(deviceType))throw Object.assign(new Error('Invalid deviceType'),{statusCode:400,name:'ValidationError'})
  const observedResolution=TELEMETRY_RESOLUTION_LADDER.includes(resolution)?resolution:null
  const bucket=Math.min(Math.floor(time/TELEMETRY_HEARTBEAT_INTERVAL_SECONDS),Math.floor(TELEMETRY_MAX_TRACKED_DURATION_SECONDS/TELEMETRY_HEARTBEAT_INTERVAL_SECONDS)-1)
  const bucketMap=JSON.stringify({[String(bucket)]:1}),geoJson=geoValue(geo)
  const sql=`INSERT INTO telemetry(id,video_id,user_id,session_token,total_watch_time,buffering_events_count,max_resolution_reached,heatmap_buckets,device_type,geo,session_started_at,last_activity_at,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::jsonb,$11,$11,$11,$11)
    ON CONFLICT(video_id,session_token) DO UPDATE SET
      user_id=COALESCE(telemetry.user_id,EXCLUDED.user_id),
      total_watch_time=telemetry.total_watch_time+EXCLUDED.total_watch_time,
      buffering_events_count=telemetry.buffering_events_count+EXCLUDED.buffering_events_count,
      max_resolution_reached=CASE WHEN EXCLUDED.max_resolution_reached IS NULL THEN telemetry.max_resolution_reached
        WHEN telemetry.max_resolution_reached IS NULL OR array_position(ARRAY['144p','240p','360p','480p','720p','1080p','1440p','2160p']::text[],EXCLUDED.max_resolution_reached)>array_position(ARRAY['144p','240p','360p','480p','720p','1080p','1440p','2160p']::text[],telemetry.max_resolution_reached) THEN EXCLUDED.max_resolution_reached ELSE telemetry.max_resolution_reached END,
      heatmap_buckets=telemetry.heatmap_buckets || EXCLUDED.heatmap_buckets,
      device_type=COALESCE(telemetry.device_type,EXCLUDED.device_type),geo=COALESCE(telemetry.geo,EXCLUDED.geo),
      session_started_at=COALESCE(telemetry.session_started_at,EXCLUDED.session_started_at),
      last_activity_at=EXCLUDED.last_activity_at,updated_at=EXCLUDED.updated_at
    RETURNING ${cols}`
  const {rows}=await db(executor).query(sql,[id?idString(id):generateId(),video,userId==null?null:idString(userId,'userId'),token,credited,buffers,observedResolution,bucketMap,deviceType,geoJson?JSON.stringify(geoJson):null,now])
  return serialize(rows[0])
})
export const listTelemetryForVideo=async({videoId,page=1,limit=100,skip}={},executor)=>{
  const p=pageOptions({page,limit,skip},500);const vid=idString(videoId,'videoId')
  const count=await db(executor).query('SELECT count(*)::int AS count FROM telemetry WHERE video_id=$1',[vid])
  const {rows}=await db(executor).query(`SELECT ${cols} FROM telemetry WHERE video_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3`,[vid,p.limit,p.skip])
  return {items:rows.map(serialize),total:count.rows[0].count,page:p.page,limit:p.limit}
}
export const countTelemetry=async({videoId,userId}={},executor)=>{const where=[],values=[];if(videoId){values.push(idString(videoId,'videoId'));where.push(`video_id=$${values.length}`)}if(userId!==undefined){values.push(userId==null?null:idString(userId,'userId'));where.push(`user_id IS NOT DISTINCT FROM $${values.length}`)}const {rows}=await db(executor).query(`SELECT count(*)::int AS count FROM telemetry${where.length?` WHERE ${where.join(' AND ')}`:''}`,values);return rows[0].count}
export const deleteExpiredTelemetry=async(cutoff=new Date(Date.now()-TELEMETRY_RETENTION_DAYS*86400000),executor)=>{
  const {rowCount}=await db(executor).query('DELETE FROM telemetry WHERE last_activity_at IS NOT NULL AND last_activity_at < $1',[cutoff]);return rowCount
}
export const getVideoAnalytics=async(videoId,executor)=>{
  const vid=idString(videoId,'videoId')
  const [
    { rows: statsRows },
    { rows: deviceRows },
    { rows: geoRows },
    { rows: bucketRows },
    { rows: resolutionRows },
  ] = await Promise.all([
    db(executor).query(`SELECT count(*)::int AS unique_sessions, round(COALESCE(avg(total_watch_time),0),1) AS average_watch_time, COALESCE(sum(buffering_events_count),0) AS total_buffering_events FROM telemetry WHERE video_id=$1`,[vid]),
    db(executor).query(`SELECT device_type, count(*)::int AS count FROM telemetry WHERE video_id=$1 GROUP BY device_type`,[vid]),
    db(executor).query(`SELECT geo->>'country' AS country, count(*)::int AS count
      FROM telemetry
      WHERE video_id=$1 AND jsonb_typeof(geo->'country') = 'string'
        AND geo->>'country' <> ''
      GROUP BY geo->>'country'`,[vid]),
    db(executor).query(`WITH parsed_bucket_keys AS (
        SELECT CASE WHEN kv.key ~ '^-?[0-9]+$' AND length(kv.key) <= 128 THEN kv.key::numeric END AS numeric_id
        FROM telemetry t
        CROSS JOIN LATERAL jsonb_each_text(COALESCE(t.heatmap_buckets,'{}'::jsonb)) AS kv
        WHERE t.video_id=$1
      ), converted_bucket_keys AS (
        SELECT CASE WHEN numeric_id BETWEEN -2147483648 AND 2147483647 THEN numeric_id::int END AS bucket_id
        FROM parsed_bucket_keys
      )
      SELECT bucket_id AS _id, count(*)::int AS sessions
      FROM converted_bucket_keys
      WHERE bucket_id >= 0
      GROUP BY bucket_id
      ORDER BY bucket_id`,[vid]),
    db(executor).query(`SELECT max_resolution_reached FROM telemetry WHERE video_id=$1 AND max_resolution_reached IS NOT NULL`,[vid]),
  ])
  const stats = statsRows[0] || { unique_sessions: 0, average_watch_time: 0, total_buffering_events: 0 }
  const devicesMap = {}
  for (const row of deviceRows) devicesMap[row.device_type] = row.count
  const countries = geoRows.map((row) => ({ country: row.country, viewers: row.count }))
  const buckets = bucketRows.map((row) => ({ _id: row._id, sessions: row.sessions }))
  const resolutionsReached = resolutionRows.map((row) => row.max_resolution_reached).filter(Boolean)
  return {
    uniqueSessions: Number(stats.unique_sessions),
    averageWatchTime: Number(stats.average_watch_time),
    totalBufferingEvents: Number(stats.total_buffering_events),
    devices: devicesMap,
    countries,
    buckets,
    resolutionsReached,
  }
}
