import assert from 'node:assert/strict'
import { getPool, closePool, withTransaction } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { deleteUserContent } from '../repositories/userRepository.js'
import { createPgFixtures } from './helpers/pgFixtures.mjs'
import { createVideo, getVideoById, updateVideoFields, incrementVideoCounter, replaceVideoCategories, replaceVideoTags, deleteVideoWithDependents } from '../repositories/videoRepository.js'
import { createCategory, getCategoryById, replaceCategoryTags, adjustCategoryUsageCount } from '../repositories/categoryRepository.js'
import { createTag, getTagById, replaceTagCategories, adjustTagUsageCount } from '../repositories/tagRepository.js'
import { createComment, getCommentById, countComments, incrementCommentCounter, deleteCommentWithReplies } from '../repositories/commentRepository.js'
import { setCommentLike, findCommentLike } from '../repositories/commentLikeRepository.js'
import { upsertInteraction, findInteraction, getInteractionState, countInteractions } from '../repositories/interactionRepository.js'
import { upsertSave, findSave, deleteSave, countSaves } from '../repositories/saveRepository.js'
import { createReport, getReportById, updateReportReview, deleteReport } from '../repositories/reportRepository.js'
import { upsertWatchHistory, findWatchHistoryEntry, listWatchHistoryForUser, deleteWatchHistory } from '../repositories/watchHistoryRepository.js'
import { upsertTelemetryHeartbeat, findTelemetrySession, countTelemetry, deleteExpiredTelemetry } from '../repositories/telemetryRepository.js'

let assertions=0
const check=(condition,message)=>{assertions++;assert.ok(condition,message)}
const id=()=>generateId()
const fixtures=createPgFixtures('content-repositories')
const users=[];const videos=[];const categories=[];const tags=[];const reports=[];const activities=[];const subscriptions=[]
const checkTables=['"user"','videos','categories','tags','comments','comment_likes','interactions','saves','reports','watch_history','telemetry','subscriptions','admin_activities']
const baselineCounts=new Map()
const email=(label)=>`${label}-${id()}@example.invalid`
const insertUser=async(label)=>{const user=await fixtures.user({name:label});users.push(user._id);return user}
let sectionStarted=performance.now()
const markSection=(name)=>{console.log(`[content-repositories] ${name}: ${Math.round(performance.now()-sectionStarted)}ms`);sectionStarted=performance.now()}

try {
  // The shared Neon database can contain unrelated rows; verify that this
  // suite returns every checked table to its starting count after cleanup.
  for(const table of checkTables){const {rows}=await getPool().query(`SELECT count(*)::int AS count FROM ${table}`);baselineCounts.set(table,rows[0].count)}
  markSection('table baseline snapshot')
  const owner=await insertUser('content-owner')
  const actor=await insertUser('content-actor')
  const deleter=await insertUser('content-deleter')
  const reviewer=await insertUser('content-reviewer')
  markSection('marker-prefixed users')
  const categoryA=await fixtures.category({name:'Repository Category A',slug:`repository-category-a-${id()}`});categories.push(categoryA._id)
  const categoryB=await fixtures.category({name:'Repository Category B',slug:`repository-category-b-${id()}`});categories.push(categoryB._id)
  const tagA=await fixtures.tag({name:'Repository Tag A',slug:`repository-tag-a-${id()}`});tags.push(tagA._id)
  const tagB=await fixtures.tag({name:'Repository Tag B',slug:`repository-tag-b-${id()}`});tags.push(tagB._id)
  await replaceCategoryTags(categoryA._id,[tagB._id,tagA._id])
  await replaceTagCategories(tagA._id,[categoryA._id,categoryB._id])
  check((await getCategoryById(categoryA._id)).tagIds.map((x)=>x._id).join(',')===[tagB._id,tagA._id].join(','),'category tags preserve position order')
  check(new Set((await getTagById(tagA._id)).categoryIds.map((x)=>x._id)).size===2,'tag categories preserve reverse membership')
  await adjustCategoryUsageCount(categoryA._id,2);await adjustCategoryUsageCount(categoryA._id,-20)
  await adjustTagUsageCount(tagA._id,1);await adjustTagUsageCount(tagA._id,-4)
  check((await getCategoryById(categoryA._id)).usageCount===0&&(await getTagById(tagA._id)).usageCount===0,'usage counters never go below zero')
  markSection('users, categories, tags, and link ordering')

  const video=await fixtures.video(owner._id,{title:' Repository Video ',slug:`repository-video-${id()}`,status:'published',rawFileUrl:'raw/key',hlsMasterUrl:'hls/master.m3u8',thumbnailUrl:'poster.jpg',generatedThumbnails:['poster-1.jpg'],duration:42,categoryIds:[categoryB._id,categoryA._id],tagIds:[tagB._id,tagA._id]});videos.push(video._id)
  const hydrated=await getVideoById(video._id)
  check(hydrated._id===video._id&&hydrated.title===`${fixtures.prefix}  Repository Video`&&hydrated.stats.viewsCount===0,`video serializer preserves the legacy document-facing shape and defaults (title=${hydrated.title}; views=${hydrated.stats.viewsCount})`)
  check(hydrated.uploader._id===owner._id,'video hydration includes uploader')
  check(hydrated.categoryIds.map((x)=>x._id).join(',')===[categoryB._id,categoryA._id].join(','),'video category order follows link position')
  check(hydrated.tagIds.map((x)=>x._id).join(',')===[tagB._id,tagA._id].join(','),'video tag order follows link position')
  await updateVideoFields(video._id,{isPremium:true})
  check((await getVideoById(video._id)).isPremium===true,'video update returns updated serializer')
  markSection('video creation, hydration, and update')

  const root=await fixtures.comment(video._id,actor._id,{text:'Root comment'});const reply=await fixtures.comment(video._id,deleter._id,{text:'Reply comment',parentId:root._id})
  await incrementCommentCounter(root._id,'replyCount',1);await incrementVideoCounter(video._id,'commentsCount',2)
  check((await getCommentById(reply._id)).parentId===root._id,'comment serializer retains parent id')
  const likeResults=await Promise.all(Array.from({length:5},()=>setCommentLike({commentId:root._id,userId:actor._id,liked:true})))
  check(likeResults.filter((x)=>x.changed).length===1,'concurrent comment-like upserts change one row once')
  check((await findCommentLike(root._id,actor._id)).liked===true&&likeResults.at(-1).likes===1,'comment-like counter is exact')
  await Promise.all(Array.from({length:5},()=>setCommentLike({commentId:root._id,userId:actor._id,liked:false})))
  check((await getCommentById(root._id)).likes===0,'concurrent unlike operations do not underflow')

  await Promise.all(Array.from({length:20},()=>incrementVideoCounter(video._id,'viewsCount',1)))
  check((await getVideoById(video._id)).stats.viewsCount===20,'concurrent atomic counter increments total exactly')
  await Promise.all(Array.from({length:30},()=>incrementVideoCounter(video._id,'viewsCount',-1)))
  check((await getVideoById(video._id)).stats.viewsCount===0,'concurrent decrements clamp at zero')
  markSection('comment likes and parallel counter updates')

  const interactionResults=await Promise.all(Array.from({length:5},()=>upsertInteraction({userId:actor._id,videoId:video._id,interaction:'liked'})))
  check(interactionResults.length===5&&await countInteractions({userId:actor._id,interaction:'liked'})===1,'concurrent interaction upserts keep one row')
  check((await findInteraction(actor._id,video._id)).interaction==='liked','interaction serializer returns reaction')
  await upsertInteraction({userId:actor._id,videoId:video._id,interaction:'disliked'})
  check((await getVideoById(video._id)).stats.likesCount===0&&(await getVideoById(video._id)).stats.dislikesCount===1,'reaction changes update both video counters atomically')
  check((await getInteractionState(video._id,actor._id)).disliked,'interaction-state query joins related content state')

  const saved=await upsertSave({userId:actor._id,videoId:video._id})
  check(saved.videoId===video._id&&(await findSave(actor._id,video._id))._id===saved._id,'save upsert serializes and reads one row')
  check(await countSaves({userId:actor._id})===1,'save count query returns matching count')
  check(await deleteSave(actor._id,video._id)===1,'save delete reports affected row count')
  await upsertSave({userId:actor._id,videoId:video._id})

  const report=await fixtures.report(actor._id,video._id,{reason:'Harmful or dangerous content',description:'  test report  '});reports.push(report._id)
  const reviewed=await updateReportReview({reportId:report._id,status:'reviewed',adminNote:' checked ',reviewedBy:reviewer._id})
  check(reviewed.status==='reviewed'&&reviewed.adminNote==='checked'&&reviewed.video.slug===video.slug&&reviewed.reviewer.id===reviewer._id,'report serializer hydrates video and reviewer')
  check((await getReportById(report._id)).user.email=== (await (async()=>{const {rows}=await getPool().query('SELECT email FROM "user" WHERE id=$1',[actor._id]);return rows[0].email})()),'report serializer hydrates reporter')
  check((await deleteReport(report._id))._id===report._id,'reviewed report can be removed')
  reports.splice(reports.indexOf(report._id),1)

  const history=await upsertWatchHistory({userId:actor._id,videoId:video._id,progress:20,duration:50,completed:false})
  const updatedHistory=await upsertWatchHistory({userId:actor._id,videoId:video._id,progress:60,duration:50,completed:true})
  check(history._id===updatedHistory._id&&updatedHistory.progress===50&&updatedHistory.completed,'watch history upsert caps completed progress and reuses row')
  check((await findWatchHistoryEntry(actor._id,video._id))._id===history._id&&(await listWatchHistoryForUser({userId:actor._id})).items.length===1,'watch history read and pagination serializers work')

  const heartbeat=({elapsed=1,resolution='720p',currentTime=15}={})=>upsertTelemetryHeartbeat({videoId:video._id,userId:actor._id,sessionToken:`${fixtures.prefix}-repo-session`,currentTime,elapsed,bufferingEvents:1,resolution,deviceType:'mobile',geo:{country:'BD',region:'Dhaka'}})
  const heartbeatRows=await Promise.all(Array.from({length:10},()=>heartbeat()))
  check(heartbeatRows.length===10&&await countTelemetry({videoId:video._id})===1,'concurrent telemetry heartbeats keep one session row')
  const session=await findTelemetrySession(video._id,`${fixtures.prefix}-repo-session`)
  check(session.totalWatchTime===10&&session.bufferingEventsCount===10&&session.heatmapBuckets['1']===1,'telemetry counters and JSONB bucket merge are atomic')
  check(session.maxResolutionReached==='720p'&&session.geo.region==='Dhaka','telemetry preserves highest resolution and first-contact geo')
  check(await deleteExpiredTelemetry(new Date('2000-01-01'))===0,'telemetry cleanup safely handles no expired sessions')

  check(await deleteWatchHistory({userId:actor._id,videoId:video._id})===1,'watch history delete removes its pair')
  markSection('interactions, saves, reports, history, and telemetry')

  const before=await getVideoById(video._id)
  await assert.rejects(withTransaction(async(client)=>{
    await createComment({videoId:video._id,userId:actor._id,text:'rolled back comment'},client)
    await incrementVideoCounter(video._id,'commentsCount',1,client)
    await incrementCommentCounter(root._id,'replyCount',1,client)
    throw new Error('forced rollback')
  }),/forced rollback/)
  check((await countComments({videoId:video._id}))===2&&(await getVideoById(video._id)).stats.commentsCount===before.stats.commentsCount,'multi-step comment and counter transaction rolls back fully')

  // Deleting a user's content corrects denormalized counters before FK cascades.
  await setCommentLike({commentId:root._id,userId:deleter._id,liked:true})
  await upsertInteraction({userId:deleter._id,videoId:video._id,interaction:'liked'})
  await upsertSave({userId:deleter._id,videoId:video._id})
  await createReport({userId:deleter._id,videoId:video._id,reason:'Real violent sex'})
  await upsertWatchHistory({userId:deleter._id,videoId:video._id,progress:1,duration:4})
  await upsertTelemetryHeartbeat({videoId:video._id,userId:deleter._id,sessionToken:`${fixtures.prefix}-delete-user-session`,currentTime:0})
  const deletion=await deleteUserContent(deleter._id)
  check(deletion.deleted&&deletion.affected.comments===1&&deletion.affected.interactions===1,'deleteUserContent reports dependent rows')
  check((await getCommentById(root._id)).replyCount===0&&(await getCommentById(root._id)).likes===0,'deleteUserContent fixes reply and comment-like counters')
  check((await getVideoById(video._id)).stats.commentsCount===1&&(await getVideoById(video._id)).stats.likesCount===0,'deleteUserContent fixes video comment and reaction counters')
  users.splice(users.indexOf(deleter._id),1)

  // Restrict policies are surfaced through the shared PostgreSQL error mapper.
  const blockedVideoOwner=await insertUser('blocked-video');const blockerVideo=await fixtures.video(blockedVideoOwner._id,{title:'Blocker',slug:`block-video-${id()}`});videos.push(blockerVideo._id)
  await assert.rejects(deleteUserContent(blockedVideoOwner._id),(e)=>e.statusCode===400&&e.name==='ValidationError')
  const blockedAdmin=await insertUser('blocked-admin');const activityId=id();activities.push(activityId);fixtures.track('activities',{id:activityId})
  await getPool().query(`INSERT INTO admin_activities(id,actor_user_id,actor_type,action,entity_type,entity_id) VALUES($1,$2,'admin',$3,'user',$4)`,[activityId,blockedAdmin._id,`${fixtures.prefix}-test`,id()])
  await assert.rejects(deleteUserContent(blockedAdmin._id),(e)=>e.statusCode===400&&e.name==='ValidationError')
  const blockedSubscription=await insertUser('blocked-subscription');const subscriptionId=id();subscriptions.push(subscriptionId);fixtures.track('subscriptions',{id:subscriptionId})
  await getPool().query('INSERT INTO subscriptions(id,user_id,stripe_customer_id,stripe_subscription_id) VALUES($1,$2,$3,$4)',[subscriptionId,blockedSubscription._id,`${fixtures.prefix}-cus-${id()}`,`${fixtures.prefix}-sub-${id()}`])
  await assert.rejects(deleteUserContent(blockedSubscription._id),(e)=>e.statusCode===400&&e.name==='ValidationError')

  // Cascades remove dependents and return external-storage references before the caller commits.
  await assert.rejects(createCategory({name:`${fixtures.prefix} Duplicate`,slug:categoryA.slug}),(e)=>e.statusCode===409&&e.code===11000)
  await assert.rejects(createComment({videoId:video._id,userId:id(),text:'orphan'}),(e)=>e.statusCode===400&&e.name==='ValidationError')
  check(true,'unique and foreign-key database errors map to application errors')

  const deleted=await withTransaction(async(client)=>{
    const result=await deleteVideoWithDependents(video._id,client)
    check(result.categoryIds.includes(categoryA._id)&&result.tagIds.includes(tagA._id),'video delete returns category and tag ids')
    check(result.storage.rawFileUrl==='raw/key'&&result.storage.hlsMasterUrl==='hls/master.m3u8','video delete returns storage URLs for post-commit cleanup')
    const remaining=await client.query(`SELECT
      (SELECT count(*) FROM comments WHERE video_id=$1)+(SELECT count(*) FROM interactions WHERE video_id=$1)+
      (SELECT count(*) FROM saves WHERE video_id=$1)+(SELECT count(*) FROM reports WHERE video_id=$1)+
      (SELECT count(*) FROM watch_history WHERE video_id=$1)+(SELECT count(*) FROM telemetry WHERE video_id=$1)+
      (SELECT count(*) FROM video_categories WHERE video_id=$1)+(SELECT count(*) FROM video_tags WHERE video_id=$1) AS count`,[video._id])
    check(Number(remaining.rows[0].count)===0,'video deletion cascades all requested dependents')
    return result
  })
  check(Boolean(deleted),'video deletion repository returns deleted data')
  markSection('delete policy and video cascade')
} finally {
  const pool=getPool()
  await fixtures.cleanup()
  for(const table of checkTables){const {rows}=await pool.query(`SELECT count(*)::int AS count FROM ${table}`);check(rows[0].count===baselineCounts.get(table),`test cleanup leaves ${table} unchanged`)}
  await closePool()
}
console.log(`PostgreSQL content repository verification passed (${assertions} assertions; test rows cleaned).`)
