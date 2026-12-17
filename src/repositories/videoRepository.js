import { getPool, withTransaction } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { db, idString, mapDbError, nonNegativeNumber, pageOptions, requiredText } from './contentRepositoryUtils.js'

const videoColumns = `v.id AS "_id", v.title, v.slug, v.description,
  v.uploader_id AS "uploaderId", v.raw_file_url AS "rawFileUrl", v.hls_master_url AS "hlsMasterUrl",
  v.thumbnail_url AS "thumbnailUrl", v.generated_thumbnails AS "generatedThumbnails",
  v.media_width AS "mediaWidth", v.media_height AS "mediaHeight", v.orientation,
  v.thumbnail_kind AS "thumbnailKind",
  jsonb_build_object('left', jsonb_build_object('timestamp', v.composite_left_timestamp),
    'center', jsonb_build_object('timestamp', v.composite_center_timestamp),
    'right', jsonb_build_object('timestamp', v.composite_right_timestamp)) AS "compositeConfig",
  v.sprite_sheet_url AS "spriteSheetUrl", v.vtt_url AS "vttUrl", v.duration,
  v.resolutions_available AS "resolutionsAvailable", v.status, v.processing_error AS "processingError",
  v.is_featured AS "isFeatured", v.is_premium AS "isPremium", v.processing_progress AS "processingProgress",
  v.processing_job_id AS "processingJobId", v.processing_stage AS "processingStage",
  jsonb_build_object('viewsCount',v.stats_views_count,'likesCount',v.stats_likes_count,
    'dislikesCount',v.stats_dislikes_count,'commentsCount',v.stats_comments_count) AS stats,
  v.deletion_status AS "deletionStatus", v.storage_cleanup_status AS "storageCleanupStatus",
  v.storage_cleanup_at AS "storageCleanupAt", v.storage_cleanup_error AS "storageCleanupError",
  jsonb_build_object('rawFiles',v.storage_cleanup_raw_files,'hlsFiles',v.storage_cleanup_hls_files,
    'posterFiles',v.storage_cleanup_poster_files,'cloudObjects',v.storage_cleanup_cloud_objects) AS "storageCleanupSummary",
  v.created_at AS "createdAt", v.updated_at AS "updatedAt"`
const categoryJson = `COALESCE((SELECT jsonb_agg(jsonb_build_object('_id',c.id,'name',c.name,'slug',c.slug) ORDER BY vc.position,c.id)
  FROM video_categories vc JOIN categories c ON c.id=vc.category_id WHERE vc.video_id=v.id),'[]'::jsonb)`
const tagJson = `COALESCE((SELECT jsonb_agg(jsonb_build_object('_id',t.id,'name',t.name,'slug',t.slug) ORDER BY vt.position,t.id)
  FROM video_tags vt JOIN tags t ON t.id=vt.tag_id WHERE vt.video_id=v.id),'[]'::jsonb)`
const uploaderJson = `CASE WHEN u.id IS NULL THEN NULL ELSE jsonb_build_object('_id',u.id,'name',u.name,'email',u.email,'image',u.image) END`
// A linked video's metadata is public only while its news post is published.
// Keep this predicate on every public video query; admin/recovery queries use
// the unfiltered baseSelect deliberately.
const publicPostVisibility = `(v.quote_id IS NULL OR EXISTS (SELECT 1 FROM quotes qp WHERE qp.id=v.quote_id AND qp.status='published'))`
const baseSelect = `SELECT ${videoColumns}, ${uploaderJson} AS uploader, ${categoryJson} AS "categoryIds", ${tagJson} AS "tagIds"
  FROM videos v LEFT JOIN "user" u ON u.id=v.uploader_id`
const videoValues = (data = {}) => {
  const title = requiredText(data.title, 'title')
  const slug = requiredText(data.slug, 'slug').toLowerCase()
  const status = data.status ?? 'draft'
  const orientation = data.orientation ?? 'landscape'
  const thumbnailKind = data.thumbnailKind ?? 'generated'
  const processingStage = data.processingStage ?? 'queued'
  const allowedStatus = ['draft','processing','ready','published','archived','failed']
  if (!allowedStatus.includes(status)) throw Object.assign(new Error('Invalid video status'), { statusCode: 400, name: 'ValidationError' })
  if (!['landscape','portrait'].includes(orientation)) throw Object.assign(new Error('Invalid video orientation'), { statusCode: 400, name: 'ValidationError' })
  if (!['generated','composite','custom'].includes(thumbnailKind)) throw Object.assign(new Error('Invalid thumbnail kind'), { statusCode: 400, name: 'ValidationError' })
  if (!['uploading','queued','processing','generating_thumbnails','processed','syncing','synced','failed'].includes(processingStage)) throw Object.assign(new Error('Invalid processing stage'), { statusCode: 400, name: 'ValidationError' })
  const composite = data.compositeConfig || {}
  const timestamp = (part) => part?.timestamp == null ? null : nonNegativeNumber(part.timestamp, `compositeConfig.${part === composite.left ? 'left' : part === composite.center ? 'center' : 'right'}.timestamp`)
  return [
    title, slug, data.description == null ? '' : String(data.description).trim(), idString(data.uploaderId, 'uploaderId'),
    data.rawFileUrl ?? '', data.hlsMasterUrl ?? '', data.thumbnailUrl ?? '', data.generatedThumbnails ?? [],
    data.mediaWidth ?? null, data.mediaHeight ?? null, orientation, thumbnailKind,
    timestamp(composite.left), timestamp(composite.center), timestamp(composite.right), data.spriteSheetUrl ?? '', data.vttUrl ?? '',
    nonNegativeNumber(data.duration, 'duration'), data.resolutionsAvailable ?? [], status, data.processingError ?? '',
    Boolean(data.isFeatured), Boolean(data.isPremium), nonNegativeNumber(data.processingProgress, 'processingProgress'),
    data.processingJobId ?? '', processingStage,
  ]
}
const serializeVideo = (row) => row && ({
  ...row,
  _id: String(row._id),
  uploader: row.uploader,
  categoryIds: row.categoryIds || [],
  tagIds: row.tagIds || [],
  generatedThumbnails: row.generatedThumbnails || [],
  resolutionsAvailable: row.resolutionsAvailable || [],
  stats: row.stats || { viewsCount: 0, likesCount: 0, dislikesCount: 0, commentsCount: 0 },
  storageCleanupSummary: row.storageCleanupSummary || { rawFiles: 0, hlsFiles: 0, posterFiles: 0, cloudObjects: 0 },
})
const allowedVideoFields = {
  title:'title', slug:'slug', description:'description', rawFileUrl:'raw_file_url', hlsMasterUrl:'hls_master_url',
  thumbnailUrl:'thumbnail_url', generatedThumbnails:'generated_thumbnails', mediaWidth:'media_width', mediaHeight:'media_height',
  orientation:'orientation', thumbnailKind:'thumbnail_kind', spriteSheetUrl:'sprite_sheet_url', vttUrl:'vtt_url', duration:'duration',
  resolutionsAvailable:'resolutions_available', status:'status', processingError:'processing_error', isFeatured:'is_featured',
  isPremium:'is_premium', processingProgress:'processing_progress', processingJobId:'processing_job_id', processingStage:'processing_stage',
  deletionStatus:'deletion_status', storageCleanupStatus:'storage_cleanup_status', storageCleanupAt:'storage_cleanup_at',
  storageCleanupError:'storage_cleanup_error', compositeLeftTimestamp:'composite_left_timestamp',
  compositeCenterTimestamp:'composite_center_timestamp', compositeRightTimestamp:'composite_right_timestamp',
}
const orderings = {
  newest: 'v.created_at DESC, v.id DESC',
  popular: 'v.stats_views_count DESC, v.created_at DESC, v.id DESC',
  oldest: 'v.created_at ASC, v.id ASC',
  title: 'v.title ASC, v.id ASC',
}

export const createVideo = async (data, executor) => mapDbError(async () => {
  if (!executor && (Array.isArray(data.categoryIds) || Array.isArray(data.tagIds))) return withTransaction((client) => createVideo(data, client))
  const values = videoValues(data)
  const id = data.id ? idString(data.id) : generateId()
  const sql = `INSERT INTO videos (id,title,slug,description,uploader_id,raw_file_url,hls_master_url,thumbnail_url,generated_thumbnails,media_width,media_height,orientation,thumbnail_kind,composite_left_timestamp,composite_center_timestamp,composite_right_timestamp,sprite_sheet_url,vtt_url,duration,resolutions_available,status,processing_error,is_featured,is_premium,processing_progress,processing_job_id,processing_stage)
    VALUES ($1,${values.map((_,i)=>`$${i+2}`).join(',')}) RETURNING id`
  await db(executor).query(sql, [id, ...values])
  if(Array.isArray(data.categoryIds))await replaceVideoCategories(id,data.categoryIds,executor)
  if(Array.isArray(data.tagIds))await replaceVideoTags(id,data.tagIds,executor)
  const { rows } = await db(executor).query(`${baseSelect} WHERE v.id=$1`, [id])
  return serializeVideo(rows[0])
})

export const getVideoById = async (id, executor) => {
  const { rows } = await db(executor).query(`${baseSelect} WHERE v.id=$1 LIMIT 1`, [idString(id)])
  return serializeVideo(rows[0])
}
export const getPublicVideoById = async (id, executor) => {
  const { rows } = await db(executor).query(`${baseSelect} WHERE v.id=$1 AND v.status='published' AND ${publicPostVisibility} LIMIT 1`, [idString(id)])
  return serializeVideo(rows[0])
}
export const getPublicVideoAvailabilityById = async (id, executor) => {
  const { rows } = await db(executor).query(`SELECT v.id AS "_id",v.status,v.is_premium AS "isPremium" FROM videos v
    WHERE v.id=$1 AND v.status='published' AND ${publicPostVisibility} LIMIT 1`, [idString(id)])
  return rows[0] || null
}
export const getVideoSummaryById = async (id, executor) => {
  const { rows } = await db(executor).query(`SELECT id AS "_id",status,"deletion_status" AS "deletionStatus",title FROM videos WHERE id=$1 LIMIT 1`, [idString(id)])
  return rows[0] || null
}
export const getPublishedVideoPremiumById = async (id, executor) => {
  const { rows } = await db(executor).query(`SELECT v.id AS "_id",v.is_premium AS "isPremium" FROM videos v WHERE v.id=$1 AND v.status='published' AND ${publicPostVisibility} LIMIT 1`, [idString(id)])
  return rows[0] || null
}
export const getVideoBySlug = async (slug, executor) => {
  const { rows } = await db(executor).query(`${baseSelect} WHERE v.slug=$1 LIMIT 1`, [String(slug).trim().toLowerCase()])
  return serializeVideo(rows[0])
}
export const listVideoSlugsMatching = async (base, excludeId, executor) => {
  const values = [`${String(base).trim().toLowerCase()}%`]
  let where = 'lower(slug) LIKE $1'
  if (excludeId) { values.push(idString(excludeId)); where += ` AND id<>$${values.length}` }
  const { rows } = await db(executor).query(`SELECT slug FROM videos WHERE ${where} ORDER BY id`, values)
  return rows
}
export const listFeaturedVideos = async (limit = 10, executor) => {
  const size = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 10))
  const { rows } = await db(executor).query(`${baseSelect} WHERE v.is_featured=true AND v.status='published' AND ${publicPostVisibility} ORDER BY v.created_at DESC,v.id DESC LIMIT $1`, [size])
  return rows.map(serializeVideo)
}
export const listPublishedVideos = async ({ page = 1, limit = 20, skip, order = 'newest', categoryId, tagId, categoryIds, tagIds, excludedIds, uploaderId, isPremium, search, createdAfter, createdBefore, minViews, hasThumbnail = false } = {}, executor) => {
  const pagination = pageOptions({page,limit,skip})
  const values=[]; const where=[`v.status='published'`, publicPostVisibility]
  for (const [field,value] of [['categoryId',categoryId],['tagId',tagId],['uploaderId',uploaderId]]) if(value != null){values.push(String(value)); where.push(field==='categoryId'?`EXISTS(SELECT 1 FROM video_categories x WHERE x.video_id=v.id AND x.category_id=$${values.length})`:field==='tagId'?`EXISTS(SELECT 1 FROM video_tags x WHERE x.video_id=v.id AND x.tag_id=$${values.length})`:`v.uploader_id=$${values.length}`)}
  if(Array.isArray(categoryIds)&&categoryIds.length){values.push(categoryIds.map(String));where.push(`EXISTS(SELECT 1 FROM video_categories x WHERE x.video_id=v.id AND x.category_id=ANY($${values.length}::text[]))`)}
  if(Array.isArray(tagIds)&&tagIds.length){values.push(tagIds.map(String));where.push(`EXISTS(SELECT 1 FROM video_tags x WHERE x.video_id=v.id AND x.tag_id=ANY($${values.length}::text[]))`)}
  if(Array.isArray(excludedIds)&&excludedIds.length){values.push(excludedIds.map(String));where.push(`NOT (v.id=ANY($${values.length}::text[]))`)}
  if (typeof isPremium === 'boolean') { values.push(isPremium); where.push(`v.is_premium=$${values.length}`) }
  if(search){values.push(`%${String(search).trim().replace(/[\\%_]/g,'\\$&')}%`);where.push(`(v.title ILIKE $${values.length} ESCAPE '\\' OR v.description ILIKE $${values.length} ESCAPE '\\')`)}
  if(createdAfter){values.push(createdAfter);where.push(`v.created_at >= $${values.length}`)}
  if(createdBefore){values.push(createdBefore);where.push(`v.created_at < $${values.length}`)}
  if(minViews!=null){values.push(nonNegativeNumber(minViews,'minViews'));where.push(`v.stats_views_count >= $${values.length}`)}
  if(hasThumbnail)where.push(`(NULLIF(v.thumbnail_url,'') IS NOT NULL OR (jsonb_typeof(v.generated_thumbnails)='array' AND jsonb_array_length(v.generated_thumbnails)>0))`)
  const {rows}=await db(executor).query(`${baseSelect} WHERE ${where.join(' AND ')} ORDER BY ${orderings[order]||orderings.newest} LIMIT $${values.length+1} OFFSET $${values.length+2}`,[...values,pagination.limit,pagination.skip])
  const count=await db(executor).query(`SELECT count(*)::int AS count FROM videos v WHERE ${where.join(' AND ')}`,values)
  return { videos:rows.map(serializeVideo), total:count.rows[0].count, page:pagination.page, limit:pagination.limit }
}
export const listPublishedVideoCandidates = async ({limit=500,...filters}={},executor) => {
  const size=Math.max(1,Math.min(1000,Number.parseInt(limit,10)||500))
  const result=await listPublishedVideos({...filters,page:1,limit:size},executor)
  return result.videos
}
export const listRelatedVideoCandidates = async (currentVideoId, executor) => {
  const { rows } = await db(executor).query(`${baseSelect} WHERE v.status='published' AND ${publicPostVisibility} AND v.id<>$1 ORDER BY v.created_at DESC,v.id DESC`, [idString(currentVideoId, 'videoId')])
  return rows.map(serializeVideo)
}
export const listTrendingFeedCandidates = async ({ categoryId, search } = {}, executor) => {
  const values=[];const where=[`v.status='published'`, publicPostVisibility]
  if(categoryId){values.push(idString(categoryId,'categoryId'));where.push(`EXISTS(SELECT 1 FROM video_categories x WHERE x.video_id=v.id AND x.category_id=$${values.length})`)}
  if(search){values.push(`%${String(search).trim().replace(/[\\%_]/g,'\\$&')}%`);where.push(`(v.title ILIKE $${values.length} ESCAPE '\\' OR v.description ILIKE $${values.length} ESCAPE '\\')`)}
  const {rows}=await db(executor).query(`${baseSelect} WHERE ${where.join(' AND ')} ORDER BY v.created_at DESC,v.id DESC`,values)
  return rows.map(serializeVideo)
}
export const listAdminVideos = async ({page=1,limit=15,search='',status='',categoryId,categorySlug,month,isFeatured}={},executor) => {
  const p=pageOptions({page,limit},100);const values=[];const where=[]
  if(search){values.push(`%${String(search).trim().replace(/[\\%_]/g,'\\$&')}%`);where.push(`v.title ILIKE $${values.length} ESCAPE '\\'`)}
  if(status){values.push(String(status));where.push(`v.status=$${values.length}`)}
  let resolvedCategory=categoryId
  if(!resolvedCategory&&categorySlug){const {rows}=await db(executor).query('SELECT id FROM categories WHERE slug=$1 LIMIT 1',[String(categorySlug).trim().toLowerCase()]);resolvedCategory=rows[0]?.id||null}
  if(categoryId||categorySlug){values.push(resolvedCategory||'');where.push(`EXISTS(SELECT 1 FROM video_categories vc WHERE vc.video_id=v.id AND vc.category_id=$${values.length})`)}
  if(month&&/^\d{4}-\d{2}$/.test(month)){const [year,m]=month.split('-').map(Number);values.push(new Date(Date.UTC(year,m-1,1)),new Date(Date.UTC(year,m,1)));where.push(`v.created_at >= $${values.length-1} AND v.created_at < $${values.length}`)}
  if(isFeatured==='true'||isFeatured===true)where.push('v.is_featured=true');else if(isFeatured==='false'||isFeatured===false)where.push('v.is_featured=false')
  const clause=where.length?` WHERE ${where.join(' AND ')}`:''
  const count=await db(executor).query(`SELECT count(*)::int AS count FROM videos v${clause}`,values)
  const adminSelect = `SELECT ${videoColumns}, ${uploaderJson} AS uploader, ${categoryJson} AS "categoryIds", ${tagJson} AS "tagIds",
    v.quote_id AS "quoteId", CASE WHEN q.id IS NULL THEN NULL ELSE jsonb_build_object('id',q.id,'slug',q.slug,'headline',q.headline,'status',q.status) END AS "linkedPost"
    FROM videos v LEFT JOIN "user" u ON u.id=v.uploader_id LEFT JOIN quotes q ON q.id=v.quote_id`
  const {rows}=await db(executor).query(`${adminSelect}${clause} ORDER BY v.created_at DESC,v.id DESC LIMIT $${values.length+1} OFFSET $${values.length+2}`,[...values,p.limit,p.skip])
  return {videos:rows.map(serializeVideo),total:count.rows[0].count,page:p.page,limit:p.limit}
}
export const listVideosByIds = async (ids, { publishedOnly = false } = {}, executor) => {
  const unique=[...new Set((ids||[]).filter(Boolean).map(String))]; if(!unique.length)return []
  const {rows}=await db(executor).query(`${baseSelect} WHERE v.id=ANY($1::text[]) AND ${publicPostVisibility}${publishedOnly?" AND v.status='published'":""} ORDER BY array_position($1::text[],v.id),v.id`,[unique])
  return rows.map(serializeVideo)
}
export const searchVideos = async ({ page = 1, limit = 20, skip, category, search = '', sort = 'relevance', duration = 'all' } = {}, executor) => {
  const p = pageOptions({ page, limit, skip }, 100)
  const values = []
  const where = [`v.status = 'published'`, publicPostVisibility]

  // Duration filters (seconds), mirroring the former MongoDB ranges.
  const durationRanges = {
    'under-3': ['v.duration > 0 AND v.duration < 180', null],
    '3-to-5': ['v.duration >= 180 AND v.duration < 360', null],
    '6-plus': ['v.duration >= 360', null],
  }
  if (durationRanges[duration]) where.push(durationRanges[duration][0])

  // Category filter: resolve slug to id, then match through video_categories.
  let resolvedCategoryId = null
  if (category && category !== 'all') {
    const { rows } = await db(executor).query('SELECT id FROM categories WHERE slug = $1 LIMIT 1', [String(category).trim().toLowerCase()])
    resolvedCategoryId = rows[0]?.id || null
  }
  if (resolvedCategoryId) {
    values.push(resolvedCategoryId)
    where.push(`EXISTS(SELECT 1 FROM video_categories x WHERE x.video_id = v.id AND x.category_id = $${values.length})`)
  }

  // Search: case-insensitive substring match across title, description,
  // category name, and tag name. Trigram indexes on title/description support
  // the ILIKE pattern; category/tag lookups use EXISTS semi-joins.
  const safe = String(search || '').replace(/[\\%_]/g, '\\$&')
  let searchParam = null
  if (safe) {
    values.push(`%${safe}%`)
    searchParam = values.length
    where.push(`(v.title ILIKE $${searchParam} ESCAPE '\\' OR v.description ILIKE $${searchParam} ESCAPE '\\'
      OR EXISTS(SELECT 1 FROM categories c JOIN video_categories vc ON vc.video_id = v.id AND vc.category_id = c.id WHERE c.name ILIKE $${searchParam} ESCAPE '\\')
      OR EXISTS(SELECT 1 FROM tags t JOIN video_tags vt ON vt.video_id = v.id AND vt.tag_id = t.id WHERE t.name ILIKE $${searchParam} ESCAPE '\\'))`)
  }

  // Score: title=100, category=50, tag=30, description=10 (mirrors MongoDB pipeline weights).
  // Empty search matches every present legacy field; preserve its relevance weights.
  const scoreSql = safe
    ? `((CASE WHEN v.title ILIKE $${searchParam} ESCAPE '\\' THEN 100 ELSE 0 END) +
       (CASE WHEN EXISTS(SELECT 1 FROM categories c JOIN video_categories vc ON vc.video_id = v.id AND vc.category_id = c.id WHERE c.name ILIKE $${searchParam} ESCAPE '\\') THEN 50 ELSE 0 END) +
       (CASE WHEN EXISTS(SELECT 1 FROM tags t JOIN video_tags vt ON vt.video_id = v.id AND vt.tag_id = t.id WHERE t.name ILIKE $${searchParam} ESCAPE '\\') THEN 30 ELSE 0 END) +
       (CASE WHEN v.description ILIKE $${searchParam} ESCAPE '\\' THEN 10 ELSE 0 END)) AS score`
    : `((100 + CASE WHEN EXISTS(SELECT 1 FROM categories c JOIN video_categories vc ON vc.video_id = v.id AND vc.category_id = c.id WHERE c.name ILIKE '%%') THEN 50 ELSE 0 END +
       CASE WHEN EXISTS(SELECT 1 FROM tags t JOIN video_tags vt ON vt.video_id = v.id AND vt.tag_id = t.id WHERE t.name ILIKE '%%') THEN 30 ELSE 0 END + 10)) AS score`


  const orderSql = sort === 'newest' ? 'v.created_at DESC, v.id DESC'
    : sort === 'oldest' ? 'v.created_at ASC, v.id ASC'
    : sort === 'most-viewed' ? 'v.stats_views_count DESC, v.created_at DESC, v.id DESC'
    : 'score DESC, v.created_at DESC, v.id DESC'

  const { rows } = await db(executor).query(`
    SELECT ${videoColumns}, ${uploaderJson} AS uploader, ${categoryJson} AS "categoryIds", ${tagJson} AS "tagIds", ${scoreSql}
    FROM videos v
    LEFT JOIN "user" u ON u.id = v.uploader_id
    WHERE ${where.join(' AND ')}
    ORDER BY ${orderSql}
    LIMIT $${values.length + 1} OFFSET $${values.length + 2}
  `, [...values, p.limit, p.skip])

  const count = await db(executor).query(`SELECT count(*)::int AS count FROM videos v WHERE ${where.join(' AND ')}`, values)

  return { videos: rows.map(serializeVideo), total: count.rows[0].count, page: p.page, limit: p.limit }
}

export const videoStatusBuckets = async (executor) => {
  const { rows } = await db(executor).query(`SELECT status, count(*)::int AS count FROM videos GROUP BY status`)
  return rows
}

export const videoAggregateStats = async (executor) => {
  const { rows } = await db(executor).query(`
    SELECT
      COALESCE(sum(stats_views_count), 0) AS total_views,
      COALESCE(sum(stats_likes_count), 0) AS total_likes,
      COALESCE(sum(stats_dislikes_count), 0) AS total_dislikes,
      COALESCE(sum(stats_comments_count), 0) AS total_comments
    FROM videos
  `)
  return rows[0]
}

export const countVideos = async ({ status, createdAfter } = {}, executor) => {
  const values=[];const where=[]
  if(status){values.push(status);where.push(`status=$${values.length}`)}
  if(createdAfter){values.push(createdAfter);where.push(`created_at >= $${values.length}`)}
  const {rows}=await db(executor).query(`SELECT count(*)::int AS count FROM videos${where.length?` WHERE ${where.join(' AND ')}`:''}`,values)
  return rows[0].count
}
export const listStaleProcessingVideos = async ({ cutoff, limit = 100 } = {}, executor) => {
  const size=Math.max(1,Math.min(500,Number.parseInt(limit,10)||100))
  const {rows}=await db(executor).query(`${baseSelect} WHERE v.status='processing' AND v.updated_at < $1 ORDER BY v.updated_at ASC,v.id ASC LIMIT $2`,[cutoff,size])
  return rows.map(serializeVideo)
}
export const listVideosForCleanup = async ({ status = 'failed', limit } = {}, executor) => {
  const values=[status]
  const limitSql=limit==null?'':(values.push(Math.max(1,Math.min(500,Number.parseInt(limit,10)||100))),` LIMIT $${values.length}`)
  const {rows}=await db(executor).query(`${baseSelect} WHERE v.status=$1 ORDER BY v.updated_at ASC,v.id ASC${limitSql}`,values)
  return rows.map(serializeVideo)
}
export const findVideosReferencingStorageUrls = async (urls, executor) => {
  const distinct=[...new Set((urls||[]).filter(Boolean).map(String))]; if(!distinct.length)return []
  const {rows}=await db(executor).query(`${baseSelect} WHERE v.raw_file_url=ANY($1::text[]) OR v.hls_master_url=ANY($1::text[]) OR v.thumbnail_url=ANY($1::text[]) OR v.sprite_sheet_url=ANY($1::text[]) OR v.vtt_url=ANY($1::text[]) ORDER BY v.id`,[distinct])
  return rows.map(serializeVideo)
}
export const listReferencedRawFileUrls = async (executor) => {
  const { rows } = await db(executor).query(`SELECT raw_file_url AS "rawFileUrl" FROM videos WHERE raw_file_url IS NOT NULL AND raw_file_url<>'' ORDER BY id`)
  return rows
}
export const findExistingVideoIds = async (ids, executor) => {
  const values = [...new Set((ids || []).filter(Boolean).map(String))]
  if (!values.length) return []
  const { rows } = await db(executor).query(`SELECT id AS "_id" FROM videos WHERE id=ANY($1::text[]) ORDER BY id`, [values])
  return rows.map((row) => ({ _id: String(row._id) }))
}
export const updateVideoFields = async (id, fields, executor) => mapDbError(async () => {
  if(!executor&&(Array.isArray(fields?.categoryIds)||Array.isArray(fields?.tagIds)))return withTransaction((client)=>updateVideoFields(id,fields,client))
  const patch={...fields}
  if(patch.compositeConfig!==undefined){const value=patch.compositeConfig||{};patch.compositeLeftTimestamp=value.left?.timestamp??null;patch.compositeCenterTimestamp=value.center?.timestamp??null;patch.compositeRightTimestamp=value.right?.timestamp??null;delete patch.compositeConfig}
  if(patch.title!==undefined)patch.title=requiredText(patch.title,'title')
  if(patch.slug!==undefined)patch.slug=requiredText(patch.slug,'slug').toLowerCase()
  if(patch.processingProgress!==undefined){patch.processingProgress=nonNegativeNumber(patch.processingProgress,'processingProgress');if(patch.processingProgress>100)throw Object.assign(new Error('processingProgress cannot exceed 100'),{statusCode:400,name:'ValidationError'})}
  if(patch.duration!==undefined)patch.duration=nonNegativeNumber(patch.duration,'duration')
  const {entries,sql,values}=setVideoPatch(patch)
  if(!entries.length&&!Array.isArray(fields?.categoryIds)&&!Array.isArray(fields?.tagIds))return getVideoById(id,executor)
  const rows=entries.length?(await db(executor).query(`UPDATE videos SET ${sql},updated_at=now() WHERE id=$1 RETURNING id`,[idString(id),...values])).rows:[{id:idString(id)}]
  if(Array.isArray(fields?.categoryIds))await replaceVideoCategories(id,fields.categoryIds,executor)
  if(Array.isArray(fields?.tagIds))await replaceVideoTags(id,fields.tagIds,executor)
  return rows[0]?getVideoById(id,executor):null
})
const setVideoPatch=(patch)=>{
  const entries=Object.entries(patch).filter(([key,value])=>allowedVideoFields[key]&&value!==undefined)
  return {entries,values:entries.map(([,value])=>value),sql:entries.map(([key],i)=>`${allowedVideoFields[key]}=$${i+2}`).join(',')}
}
export const updateProcessingState = async (id, { status, processingStage, processingProgress, processingError, processingJobId } = {}, executor) => {
  const fields={status,processingStage,processingProgress,processingError,processingJobId}
  return updateVideoFields(id,Object.fromEntries(Object.entries(fields).filter(([,v])=>v!==undefined)),executor)
}
export const incrementVideoCounter = async (id, counter, delta, executor) => {
  const columns={viewsCount:'stats_views_count',likesCount:'stats_likes_count',dislikesCount:'stats_dislikes_count',commentsCount:'stats_comments_count'}
  if(!columns[counter])throw Object.assign(new Error('Unsupported video counter'),{statusCode:400,name:'ValidationError'})
  const amount=Number(delta);if(!Number.isSafeInteger(amount))throw Object.assign(new Error('Counter delta must be an integer'),{statusCode:400,name:'ValidationError'})
  const {rows}=await db(executor).query(`UPDATE videos SET ${columns[counter]}=GREATEST(0,${columns[counter]}+$2),updated_at=now() WHERE id=$1 RETURNING ${columns[counter]} AS value`,[idString(id),amount])
  return rows[0]?.value ?? null
}
export const incrementPublishedViewCount = async (id, executor) => {
  const { rows } = await db(executor).query(`UPDATE videos v SET stats_views_count=stats_views_count+1,updated_at=now() WHERE v.id=$1 AND v.status='published' AND ${publicPostVisibility} RETURNING stats_views_count AS value`, [idString(id)])
  return rows[0]?.value ?? null
}
const replaceVideoLinks = async (videoId, ids, table, column, counterTable, executor) => {
  if(!executor)return withTransaction((client)=>replaceVideoLinks(videoId,ids,table,column,counterTable,client))
  const unique=[...new Set((ids||[]).filter(Boolean).map(String))]
  await db(executor).query('SELECT id FROM videos WHERE id=$1 FOR UPDATE',[idString(videoId)])
  const before=await db(executor).query(`SELECT ${column} AS id FROM ${table} WHERE video_id=$1 ORDER BY position,${column}`,[idString(videoId)])
  const oldIds=before.rows.map((r)=>String(r.id));const oldSet=new Set(oldIds);const nextSet=new Set(unique)
  for(const oldId of oldSet)if(!nextSet.has(oldId))await db(executor).query(`UPDATE ${counterTable} SET usage_count=GREATEST(0,usage_count-1),updated_at=now() WHERE id=$1`,[oldId])
  for(const nextId of nextSet)if(!oldSet.has(nextId))await db(executor).query(`UPDATE ${counterTable} SET usage_count=GREATEST(0,usage_count+1),updated_at=now() WHERE id=$1`,[nextId])
  await db(executor).query(`DELETE FROM ${table} WHERE video_id=$1`,[idString(videoId)])
  for(let position=0;position<unique.length;position++)await db(executor).query(`INSERT INTO ${table}(video_id,${column},position) VALUES($1,$2,$3)`,[idString(videoId),unique[position],position])
  return unique
}
export const replaceVideoCategories = async (videoId,categoryIds,executor) => replaceVideoLinks(videoId,categoryIds,'video_categories','category_id','categories',executor)
export const replaceVideoTags = async (videoId,tagIds,executor) => replaceVideoLinks(videoId,tagIds,'video_tags','tag_id','tags',executor)
export const setVideoProcessingMetadata = async (id, { status, processingStage, processingProgress, processingError, rawFileUrl, hlsMasterUrl, thumbnailUrl } = {}, executor) => {
  const patch={status,processingStage,processingProgress,processingError,rawFileUrl,hlsMasterUrl,thumbnailUrl}
  return updateVideoFields(id,Object.fromEntries(Object.entries(patch).filter(([,v])=>v!==undefined)),executor)
}
export const updateVideoStorageCleanup = async (id, { status, at, error = '', summary = {} } = {}, executor) => mapDbError(async()=>{
  if(status!=null&&!['cleaned','partial'].includes(status))throw Object.assign(new Error('Invalid storage cleanup status'),{statusCode:400,name:'ValidationError'})
  const counts=['rawFiles','hlsFiles','posterFiles','cloudObjects'].map((key)=>integerNonnegative(summary[key]??0,key))
  const {rows}=await db(executor).query(`UPDATE videos SET storage_cleanup_status=$2,storage_cleanup_at=$3,storage_cleanup_error=$4,
    storage_cleanup_raw_files=$5,storage_cleanup_hls_files=$6,storage_cleanup_poster_files=$7,storage_cleanup_cloud_objects=$8,updated_at=now()
    WHERE id=$1 RETURNING id`,[idString(id),status??null,at??null,String(error||''),...counts])
  return rows[0]?getVideoById(id,executor):null
})
const integerNonnegative=(value,field)=>{const n=Number(value);if(!Number.isSafeInteger(n)||n<0)throw Object.assign(new Error(`${field} must be a non-negative integer`),{statusCode:400,name:'ValidationError'});return n}
export const deleteVideoWithDependents = async (id, executor) => {
  if (!executor) return withTransaction((client) => deleteVideoWithDependents(id,client))
  return mapDbError(async () => {
    const video=await getVideoById(id,executor);if(!video)return null
    const links=await db(executor).query(`SELECT
      COALESCE((SELECT array_agg(category_id ORDER BY position,category_id) FROM video_categories WHERE video_id=$1),'{}') AS category_ids,
      COALESCE((SELECT array_agg(tag_id ORDER BY position,tag_id) FROM video_tags WHERE video_id=$1),'{}') AS tag_ids
      FROM videos WHERE id=$1`,[idString(id)])
    const categoryIds=links.rows[0].category_ids||[];const tagIds=links.rows[0].tag_ids||[]
    if(categoryIds.length)await db(executor).query('UPDATE categories SET usage_count=GREATEST(0,usage_count-1),updated_at=now() WHERE id=ANY($1::text[])',[categoryIds])
    if(tagIds.length)await db(executor).query('UPDATE tags SET usage_count=GREATEST(0,usage_count-1),updated_at=now() WHERE id=ANY($1::text[])',[tagIds])
    await db(executor).query('DELETE FROM videos WHERE id=$1',[idString(id)])
    return { video, categoryIds, tagIds, storage: { rawFileUrl:video.rawFileUrl, hlsMasterUrl:video.hlsMasterUrl, thumbnailUrl:video.thumbnailUrl, generatedThumbnails:video.generatedThumbnails, spriteSheetUrl:video.spriteSheetUrl, vttUrl:video.vttUrl } }
  })
}
