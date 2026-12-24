import { query as pgQuery } from '../config/pg.js'
import { pageOptions } from './contentRepositoryUtils.js'

const q = (executor, text, values = []) => (executor || { query: pgQuery }).query(text, values)

// Shared PostgreSQL transaction lock for every write that can affect lead state.
// The two-int key is stable across backend processes and database connections.
const LEAD_STORY_LOCK_KEY = [1448362819, 1]
export const lockLeadStory = async (executor) => q(executor,
  'SELECT pg_advisory_xact_lock($1::integer,$2::integer)', LEAD_STORY_LOCK_KEY)

const imageObject = (alias) => `CASE WHEN ${alias}.id IS NULL THEN NULL ELSE jsonb_build_object(
  'id', ${alias}.id, 'key', ${alias}.r2_key, 'alt', ${alias}.alt_text, 'credit', ${alias}.credit,
  'license', ${alias}.license, 'mimeType', ${alias}.mime_type, 'width', ${alias}.width, 'height', ${alias}.height
) END`

const POST_SELECT = `SELECT q.id, q.slug, q.slug_manually_edited AS "slugManuallyEdited", q.headline, q.quote_original AS original_quote,
  q.quote_translated AS translated_quote, q.original_lang AS language, q.context,
  q.speaker_id AS "speakerId", jsonb_build_object('id',s.id,'slug',s.slug,'name',s.name,'name_bn',s.name_bn,'role',q.speaker_role,'canonicalRole',s.role) AS speaker,
  q.speaker_role AS "speakerRole", q.category_id AS "categoryId", jsonb_build_object('id',c.id,'slug',c.slug,'name',c.name) AS category,
  COALESCE(tag_data.tags,'[]'::jsonb) AS tags,
  ${imageObject('si')} AS speaker_photo, ${imageObject('ci')} AS context_photo, ${imageObject('cardi')} AS card_image,
  q.speaker_photo_id AS "speakerPhotoId", q.context_image_id AS "contextImageId", q.card_image_id AS "cardImageId",
  q.context_caption AS "contextCaption", q.said_at AS "saidAt", q.said_where AS "saidWhere",
  q.article_composite_layout AS "articleCompositeLayout", q.feed_thumbnail_image_id AS "feedThumbnailImageId",
  COALESCE(social_data.cards,'[]'::jsonb) AS "socialCards",
  q.source_url AS "sourceUrl", q.source_type AS "sourceType", q.archive_url AS "archiveUrl",
  q.verification, q.checked_by AS "checkedBy", q.status, q.is_lead AS "isLead", q.published_at AS "publishedAt",
  COALESCE(correction_data.corrections,'[]'::jsonb) AS corrections,
  CASE WHEN v.id IS NULL THEN NULL ELSE jsonb_build_object('id',v.id,'title',v.title,'slug',v.slug,'status',v.status,
    'duration',v.duration,'thumbnailUrl',v.thumbnail_url,'hlsMasterUrl',v.hls_master_url,'processingError',v.processing_error) END AS video,
  v.id AS "videoId", q.created_at AS "createdAt", q.updated_at AS "updatedAt"
FROM quotes q
LEFT JOIN speakers s ON s.id=q.speaker_id
LEFT JOIN categories c ON c.id=q.category_id
LEFT JOIN images si ON si.id=q.speaker_photo_id
LEFT JOIN images ci ON ci.id=q.context_image_id
LEFT JOIN images cardi ON cardi.id=q.card_image_id
LEFT JOIN LATERAL (
  SELECT jsonb_agg(jsonb_build_object('id',sc.id,'templateId',sc.template_id,'version',sc.template_version,
    'status',sc.status,'width',sc.width,'height',sc.height,'primary',sc.is_primary,'error',sc.error,
    'image',CASE WHEN i.id IS NULL THEN NULL ELSE jsonb_build_object('id',i.id,'key',i.r2_key,'width',i.width,'height',i.height,'alt',i.alt_text) END)
    ORDER BY sc.created_at DESC) AS cards
  FROM quote_social_cards sc LEFT JOIN images i ON i.id=sc.image_id WHERE sc.quote_id=q.id
) social_data ON TRUE
LEFT JOIN videos v ON v.quote_id=q.id
LEFT JOIN LATERAL (
  SELECT jsonb_agg(jsonb_build_object('id',t.id,'slug',t.slug,'name',t.name) ORDER BY t.name) AS tags
  FROM quote_tags qt JOIN tags t ON t.id=qt.tag_id WHERE qt.quote_id=q.id
) tag_data ON TRUE
LEFT JOIN LATERAL (
  SELECT jsonb_agg(jsonb_build_object('id',cr.id,'note',cr.note,'createdAt',cr.created_at) ORDER BY cr.created_at,cr.id) AS corrections
  FROM corrections cr WHERE cr.quote_id=q.id
) correction_data ON TRUE`

const rowResult = (result) => result.rows[0] || null

export const listAdminPosts = async ({ page = 1, limit = 20, search = '', status = '', categoryId, speakerId, tagId } = {}, executor) => {
  const p = pageOptions({ page, limit }, 100)
  const values = []
  const where = []
  if (search) {
    values.push(`%${String(search).trim().replace(/[\\%_]/g, '\\$&')}%`)
    where.push(`(q.headline ILIKE $${values.length} ESCAPE '\\' OR q.quote_original ILIKE $${values.length} ESCAPE '\\' OR q.slug ILIKE $${values.length} ESCAPE '\\' OR s.name ILIKE $${values.length} ESCAPE '\\')`)
  }
  if (status) { values.push(String(status)); where.push(`q.status=$${values.length}`) }
  if (categoryId) { values.push(String(categoryId)); where.push(`q.category_id=$${values.length}`) }
  if (speakerId) { values.push(String(speakerId)); where.push(`q.speaker_id=$${values.length}`) }
  if (tagId) { values.push(String(tagId)); where.push(`EXISTS (SELECT 1 FROM quote_tags x WHERE x.quote_id=q.id AND x.tag_id=$${values.length})`) }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const count = await q(executor, `SELECT count(*)::int AS total FROM quotes q LEFT JOIN speakers s ON s.id=q.speaker_id ${clause}`, values)
  const rows = await q(executor, `${POST_SELECT} ${clause} ORDER BY q.updated_at DESC,q.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, p.limit, p.skip])
  return { posts: rows.rows, total: count.rows[0].total, page: p.page, limit: p.limit }
}

export const getAdminPostById = async (id, executor) => rowResult(await q(executor, `${POST_SELECT} WHERE q.id=$1::uuid LIMIT 1`, [id]))

const POST_COLUMNS = ['slug','slug_manually_edited','headline','quote_original','quote_translated','original_lang','context','speaker_id','speaker_role','category_id','speaker_photo_id','context_image_id','context_caption','card_image_id','article_composite_layout','feed_thumbnail_image_id','said_at','said_where','source_url','source_type','archive_url','verification','checked_by','status','is_lead','published_at']
const POST_KEYS = ['slug','slugManuallyEdited','headline','originalQuote','translatedQuote','language','context','speakerId','speakerRole','categoryId','speakerPhotoId','contextImageId','contextCaption','cardImageId','articleCompositeLayout','feedThumbnailImageId','saidAt','saidWhere','sourceUrl','sourceType','archiveUrl','verification','checkedBy','status','isLead','publishedAt']

export const savePost = async (data, executor, id = null) => {
  const values = POST_KEYS.map((key) => key === 'articleCompositeLayout' ? (data[key] || 'editorial-split') : (data[key] ?? null))
  const result = id
    ? await q(executor, `UPDATE quotes SET (${POST_COLUMNS.join(',')})=(${POST_KEYS.map((_, i) => `$${i + 1}`).join(',')}),updated_at=now() WHERE id=$${values.length + 1}::uuid RETURNING id`, [...values, id])
    : await q(executor, `INSERT INTO quotes (${POST_COLUMNS.join(',')}) VALUES (${POST_KEYS.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, values)
  if (!result.rows[0]) return null
  const postId = result.rows[0].id
  await q(executor, `UPDATE images i SET alt_text=q.headline
    FROM quotes q WHERE q.id=$1::uuid AND i.id=q.context_image_id AND NULLIF(btrim(q.headline),'') IS NOT NULL`, [postId])
  if (Array.isArray(data.tagIds)) {
    await q(executor, 'DELETE FROM quote_tags WHERE quote_id=$1::uuid', [postId])
    for (const tagId of [...new Set(data.tagIds.map(String))]) {
      await q(executor, 'INSERT INTO quote_tags(quote_id,tag_id) VALUES($1::uuid,$2)', [postId, tagId])
    }
  }
  return getAdminPostById(postId, executor)
}

export const lockPost = async (id, executor) => rowResult(await q(executor,
  'SELECT id,slug,slug_manually_edited,status,is_lead,verification,speaker_id,speaker_role,category_id,speaker_photo_id,context_image_id,headline,quote_original,quote_translated,original_lang,context,context_caption,card_image_id,article_composite_layout,feed_thumbnail_image_id,said_at,said_where,source_url,source_type,archive_url,checked_by,published_at FROM quotes WHERE id=$1::uuid FOR UPDATE', [id]))

export const setPostStatus = async (id, { status, publishedAt, isLead }, executor) => {
  const result = await q(executor, `UPDATE quotes SET status=$2,published_at=$3,is_lead=$4,updated_at=now() WHERE id=$1::uuid RETURNING id`,
    [id, status, publishedAt ?? null, Boolean(isLead)])
  return result.rows[0] ? getAdminPostById(id, executor) : null
}

export const clearPublishedLead = async (exceptId, executor) => q(executor,
  `UPDATE quotes SET is_lead=false,updated_at=now() WHERE status='published' AND is_lead AND id<>$1::uuid`, [exceptId])

export const deletePost = async (id, executor) => {
  await q(executor, 'DELETE FROM corrections WHERE quote_id=$1::uuid', [id])
  return rowResult(await q(executor, 'DELETE FROM quotes WHERE id=$1::uuid RETURNING id', [id]))
}

export const lockPostsForBatchDelete = async (ids, executor) => {
  const result = await q(executor,
    'SELECT id,status FROM quotes WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids])
  return result.rows
}

export const deletePosts = async (ids, executor) => {
  await q(executor, 'DELETE FROM corrections WHERE quote_id=ANY($1::uuid[])', [ids])
  const result = await q(executor,
    'DELETE FROM quotes WHERE id=ANY($1::uuid[]) RETURNING id', [ids])
  return result.rows.map((row) => String(row.id))
}

export const addPostCorrection = async (id, note, executor) => rowResult(await q(executor,
  'INSERT INTO corrections(quote_id,note) SELECT id,$2 FROM quotes WHERE id=$1::uuid RETURNING id,quote_id AS "postId",note,created_at AS "createdAt"', [id, note]))

export const listAdminSpeakers = async ({ search = '', page = 1, limit = 100 } = {}, executor) => {
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1)
  const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 100))
  const values = []
  const filter = search ? (values.push(`%${String(search).trim().replace(/[\\%_]/g, '\\$&')}%`), `WHERE s.name ILIKE $1 ESCAPE '\\' OR s.name_bn ILIKE $1 ESCAPE '\\' OR s.slug ILIKE $1 ESCAPE '\\'`) : ''
  const count = await q(executor, `SELECT count(*)::int AS total FROM speakers s ${filter}`, values)
  const result = await q(executor, `SELECT s.id,s.slug,s.name,s.name_bn AS "nameBn",s.role,s.created_at AS "createdAt",
    COALESCE(jsonb_agg(jsonb_build_object('id',i.id,'key',i.r2_key,'alt',i.alt_text,'credit',i.credit,'width',i.width,'height',i.height,'isDefault',sp.is_default)
      ORDER BY sp.is_default DESC,sp.created_at,i.id) FILTER (WHERE i.id IS NOT NULL),'[]'::jsonb) AS photos
    FROM speakers s LEFT JOIN speaker_photos sp ON sp.speaker_id=s.id LEFT JOIN images i ON i.id=sp.image_id
    ${filter} GROUP BY s.id ORDER BY lower(s.name),s.id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
  [...values, safeLimit, (safePage - 1) * safeLimit])
  return { speakers: result.rows, total: count.rows[0].total, page: safePage, limit: safeLimit }
}

export const createAdminSpeaker = async ({ id, slug, name, nameBn, role }, executor) => rowResult(await q(executor,
  'INSERT INTO speakers(id,slug,name,name_bn,role) VALUES($1::uuid,$2,$3,$4,$5) RETURNING id,slug,name,name_bn AS "nameBn",role,created_at AS "createdAt"',
  [id, slug, name, nameBn || null, role || null]))

export const getSpeakerById = async (id, executor) => rowResult(await q(executor, 'SELECT id,slug,name,name_bn AS "nameBn",role FROM speakers WHERE id=$1::uuid', [id]))

export const updateAdminSpeaker = async ({ id, slug, name, nameBn, role }, executor) => rowResult(await q(executor,
  'UPDATE speakers SET slug=$2,name=$3,name_bn=$4,role=$5 WHERE id=$1::uuid RETURNING id,slug,name,name_bn AS "nameBn",role,created_at AS "createdAt"',
  [id, slug, name, nameBn || null, role || null]))

export const deleteAdminSpeakerIfUnused = async (id, executor) => {
  const used = await q(executor, 'SELECT 1 FROM quotes WHERE speaker_id=$1::uuid LIMIT 1', [id])
  if (used.rows.length) return { blocked: true }
  await q(executor, 'DELETE FROM speaker_photos WHERE speaker_id=$1::uuid', [id])
  const result = await q(executor, 'DELETE FROM speakers WHERE id=$1::uuid RETURNING id', [id])
  return result.rows[0] ? { deleted: true } : null
}

export const listSpeakerPhotos = async (speakerId, executor) => {
  const result = await q(executor, `SELECT i.id,i.r2_key AS "key",i.mime_type AS "mimeType",i.width,i.height,i.alt_text AS alt,
    i.credit,i.license,sp.is_default AS "isDefault",i.created_at AS "createdAt"
    FROM speaker_photos sp JOIN images i ON i.id=sp.image_id WHERE sp.speaker_id=$1::uuid ORDER BY sp.is_default DESC,sp.created_at DESC,i.id`, [speakerId])
  return result.rows
}

export const insertImage = async ({ id, key, mimeType, width, height, alt, credit, license }, executor) => rowResult(await q(executor,
  `INSERT INTO images(id,r2_key,mime_type,width,height,alt_text,credit,license) VALUES($1::uuid,$2,$3,$4,$5,$6,$7,$8)
  RETURNING id,r2_key AS "key",mime_type AS "mimeType",width,height,alt_text AS alt,credit,license,created_at AS "createdAt"`,
  [id, key, mimeType, width, height, alt, credit, license || null]))

export const attachSpeakerPhoto = async (speakerId, imageId, isDefault, executor) => {
  await q(executor, 'SELECT id FROM speakers WHERE id=$1::uuid FOR UPDATE', [speakerId])
  if (isDefault) await q(executor, 'UPDATE speaker_photos SET is_default=false WHERE speaker_id=$1::uuid', [speakerId])
  await q(executor, 'INSERT INTO speaker_photos(speaker_id,image_id,is_default) VALUES($1::uuid,$2::uuid,$3)', [speakerId, imageId, isDefault])
}

export const setSpeakerDefaultPhoto = async (speakerId, imageId, executor) => {
  const speaker = await q(executor, 'SELECT id FROM speakers WHERE id=$1::uuid FOR UPDATE', [speakerId])
  if (!speaker.rows.length) return false
  const owned = await q(executor, 'SELECT 1 FROM speaker_photos WHERE speaker_id=$1::uuid AND image_id=$2::uuid', [speakerId, imageId])
  if (!owned.rows.length) return false
  await q(executor, 'UPDATE speaker_photos SET is_default=false WHERE speaker_id=$1::uuid', [speakerId])
  await q(executor, 'UPDATE speaker_photos SET is_default=true WHERE speaker_id=$1::uuid AND image_id=$2::uuid', [speakerId, imageId])
  return true
}

export const deleteSpeakerPhoto = async (speakerId, imageId, executor) => {
  const speaker = await q(executor, 'SELECT id FROM speakers WHERE id=$1::uuid FOR UPDATE', [speakerId])
  if (!speaker.rows.length) return null
  const photo = await q(executor, 'SELECT is_default AS "isDefault" FROM speaker_photos WHERE speaker_id=$1::uuid AND image_id=$2::uuid FOR UPDATE', [speakerId, imageId])
  if (!photo.rows.length) return null
  const quoteUse = await q(executor, 'SELECT 1 FROM quotes WHERE speaker_photo_id=$1::uuid LIMIT 1', [imageId])
  if (quoteUse.rows.length) return { blocked: true }

  await q(executor, 'DELETE FROM speaker_photos WHERE speaker_id=$1::uuid AND image_id=$2::uuid', [speakerId, imageId])
  let defaultPhotoId = null
  if (photo.rows[0].isDefault) {
    await q(executor, 'UPDATE speaker_photos SET is_default=false WHERE speaker_id=$1::uuid', [speakerId])
    const fallback = await q(executor, `SELECT image_id AS id FROM speaker_photos WHERE speaker_id=$1::uuid
      ORDER BY created_at DESC,image_id DESC LIMIT 1`, [speakerId])
    defaultPhotoId = fallback.rows[0]?.id || null
    if (defaultPhotoId) await q(executor, 'UPDATE speaker_photos SET is_default=true WHERE speaker_id=$1::uuid AND image_id=$2::uuid', [speakerId, defaultPhotoId])
  } else {
    const currentDefault = await q(executor, 'SELECT image_id AS id FROM speaker_photos WHERE speaker_id=$1::uuid AND is_default=true LIMIT 1', [speakerId])
    defaultPhotoId = currentDefault.rows[0]?.id || null
  }
  return { deletedPhotoId: imageId, wasDefault: photo.rows[0].isDefault, defaultPhotoId }
}

export const setVideoQuoteId = async (videoId, quoteId, executor) => {
  const result = await q(executor, 'UPDATE videos SET quote_id=$2::uuid,updated_at=now() WHERE id=$1 RETURNING id', [videoId, quoteId])
  return result.rows[0] || null
}

export const getLinkedVideo = async (quoteId, executor) => rowResult(await q(executor,
  'SELECT id,status FROM videos WHERE quote_id=$1::uuid FOR UPDATE', [quoteId]))

export const getVideoPostLink = async (videoId, executor) => rowResult(await q(executor,
  `SELECT v.quote_id AS "quoteId",q.slug,q.headline,q.status FROM videos v LEFT JOIN quotes q ON q.id=v.quote_id WHERE v.id=$1`, [videoId]))

export const getExistingPostSlug = async (slug, executor, exceptId = null) => rowResult(await q(executor,
  'SELECT id FROM quotes WHERE slug=$1 AND ($2::uuid IS NULL OR id<>$2::uuid) LIMIT 1', [slug, exceptId]))
