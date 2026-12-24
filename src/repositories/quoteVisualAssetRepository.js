import { query as pgQuery, withTransaction } from '../config/pg.js'
import { feedThumbnailSourceMatches, socialCardSourceMatches } from '../services/image/visualAssetSource.js'

const q = (executor, text, values = []) => (executor || { query: pgQuery }).query(text, values)
const one = (result) => result.rows[0] || null

export const getVisualSource = async (quoteId, executor) => one(await q(executor, `
  SELECT q.id AS "quoteId",q.headline,q.quote_original AS quote,q.speaker_id AS "speakerId",q.speaker_role AS role,
    s.name AS "speakerName",q.context_image_id AS "contextImageId",q.speaker_photo_id AS "speakerPhotoId",
    q.said_at AS "saidAt",q.said_where AS "saidWhere",q.verification,q.status,
    ci.r2_key AS "contextKey",ci.mime_type AS "contextMime",ci.credit AS "contextCredit",ci.license AS "contextLicense",
    si.r2_key AS "speakerKey",si.mime_type AS "speakerMime",si.credit AS "speakerCredit",si.license AS "speakerLicense"
  FROM quotes q LEFT JOIN speakers s ON s.id=q.speaker_id LEFT JOIN images ci ON ci.id=q.context_image_id
  LEFT JOIN images si ON si.id=q.speaker_photo_id WHERE q.id=$1::uuid`, [quoteId]))

export const upsertVisualAsset = async ({ id, quoteId, templateId, templateVersion, sourceFingerprint, source }) => one(await q(null, `
  INSERT INTO quote_social_cards(id,quote_id,template_id,template_version,status,source_fingerprint,
    source_quote,source_speaker_id,source_speaker_name,source_speaker_role,source_context_image_id,source_speaker_photo_id,
    source_said_at,source_said_where,source_verification,source_status,error,is_primary)
  VALUES($1::uuid,$2::uuid,$3,$4,'queued',$5,$6,$7::uuid,$8,$9,$10::uuid,$11::uuid,$12,$13,$14,$15,NULL,false)
  ON CONFLICT(quote_id,template_id,source_fingerprint) DO UPDATE SET
    status=CASE WHEN quote_social_cards.status='ready' AND quote_social_cards.template_version=EXCLUDED.template_version
      THEN 'ready' ELSE 'queued' END,
    queue_job_id=CASE WHEN quote_social_cards.status='ready' AND quote_social_cards.template_version=EXCLUDED.template_version
      THEN quote_social_cards.queue_job_id ELSE NULL END,
    template_version=EXCLUDED.template_version,source_quote=EXCLUDED.source_quote,source_speaker_id=EXCLUDED.source_speaker_id,source_speaker_name=EXCLUDED.source_speaker_name,
    source_speaker_role=EXCLUDED.source_speaker_role,source_context_image_id=EXCLUDED.source_context_image_id,
    source_speaker_photo_id=EXCLUDED.source_speaker_photo_id,source_said_at=EXCLUDED.source_said_at,
    source_said_where=EXCLUDED.source_said_where,source_verification=EXCLUDED.source_verification,source_status=EXCLUDED.source_status,
    error=NULL,updated_at=now()
  RETURNING id,quote_id AS "quoteId",template_id AS "templateId",template_version AS version,status,
    source_fingerprint AS "sourceFingerprint",queue_job_id AS "queueJobId",image_id AS "imageId",is_primary AS "primary",width,height,error,created_at AS "createdAt",updated_at AS "updatedAt"`,
  [id, quoteId, templateId, templateVersion, sourceFingerprint, source.quote, source.speakerId, source.speakerName,
    source.role, source.contextImageId, source.speakerPhotoId, source.saidAt, source.saidWhere, source.verification, source.status]))

export const listVisualAssets = async (quoteId) => (await q(null, `
  SELECT sc.id,sc.template_id AS "templateId",sc.template_version AS version,sc.status,sc.progress,sc.width,sc.height,
    sc.is_primary AS "primary",sc.error,sc.created_at AS "createdAt",sc.updated_at AS "updatedAt",
    i.id AS "imageId",i.r2_key AS "key",i.mime_type AS "mimeType",i.alt_text AS alt
  FROM quote_social_cards sc LEFT JOIN images i ON i.id=sc.image_id
  WHERE sc.quote_id=$1::uuid ORDER BY sc.template_id,sc.created_at DESC`, [quoteId])).rows

export const staleOldVisualTemplateVersions = async (quoteId, templateId, version) => withTransaction(async (client) => {
  await q(client, 'SELECT id FROM quotes WHERE id=$1::uuid FOR UPDATE', [quoteId])
  await q(client, `UPDATE quote_social_cards SET status='stale',is_primary=false,updated_at=now()
    WHERE quote_id=$1::uuid AND template_id=$2 AND template_version<>$3 AND status IN ('queued','processing','ready')`, [quoteId, templateId, version])
  if (templateId !== 'feed-thumbnail') await q(client, `UPDATE quotes SET card_image_id=NULL WHERE id=$1::uuid AND card_image_id IN
    (SELECT image_id FROM quote_social_cards WHERE quote_id=$1::uuid AND template_id=$2 AND template_version<>$3 AND status='stale')`, [quoteId, templateId, version])
})

export const markVisualAsset = async (assetId, status, error = null, progress = null) => one(await q(null,
  `UPDATE quote_social_cards SET status=$2,error=$3,progress=COALESCE($4,progress),updated_at=now() WHERE id=$1::uuid
    AND (status <> 'stale' OR $2='stale')
   RETURNING id,quote_id AS "quoteId",template_id AS "templateId",status`, [assetId, status, error, progress]))

export const claimVisualAsset = async (assetId, jobId) => one(await q(null,
  `UPDATE quote_social_cards SET status='processing',progress=2,error=NULL,updated_at=now()
   WHERE id=$1::uuid AND ((status='queued' AND (queue_job_id IS NULL OR queue_job_id=$2)) OR (status='processing' AND queue_job_id=$2))
   RETURNING id,quote_id AS "quoteId",template_id AS "templateId",template_version AS version,
    source_fingerprint AS "sourceFingerprint",source_quote AS quote,source_speaker_id AS "speakerId",source_speaker_name AS "speakerName",source_speaker_role AS role,
    source_context_image_id AS "contextImageId",source_speaker_photo_id AS "speakerPhotoId"`, [assetId, jobId]))

export const setVisualQueueJob = async (assetId, jobId) => q(null,
  'UPDATE quote_social_cards SET queue_job_id=$2,updated_at=now() WHERE id=$1::uuid AND status=\'queued\'', [assetId, String(jobId)])

export const persistVisualAsset = async ({ assetId, image, key, alt, credit = '', license = null }) => withTransaction(async (client) => {
  const quoteLock = one(await q(client, 'SELECT id FROM quotes WHERE id=(SELECT quote_id FROM quote_social_cards WHERE id=$1::uuid) FOR UPDATE', [assetId]))
  const assetResult = await q(client, 'SELECT * FROM quote_social_cards WHERE id=$1::uuid FOR UPDATE', [assetId])
  const asset = assetResult.rows[0]
  if (!asset || !quoteLock) throw new Error('Visual asset record no longer exists')
  const current = one(await q(client, `SELECT q.quote_original AS quote,q.speaker_id AS "speakerId",s.name AS "speakerName",
    q.speaker_role AS role,q.context_image_id AS "contextImageId",q.speaker_photo_id AS "speakerPhotoId",
    q.said_at AS "saidAt",q.said_where AS "saidWhere",q.verification,q.status
    FROM quotes q LEFT JOIN speakers s ON s.id=q.speaker_id WHERE q.id=$1::uuid FOR UPDATE OF q`, [asset.quote_id]))
  const sourceMatches = asset.template_id === 'feed-thumbnail'
    ? feedThumbnailSourceMatches(asset, current || {})
    : socialCardSourceMatches(asset, current || {})
  if (!current || !sourceMatches
    || asset.status !== 'processing') {
    await q(client, "UPDATE quote_social_cards SET status='stale',is_primary=false,updated_at=now() WHERE id=$1::uuid", [assetId])
    return { stale: true }
  }
  const imageIdResult = await q(client, `INSERT INTO images(r2_key,mime_type,width,height,alt_text,credit,license)
    VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [key, image.mimeType, image.width, image.height, alt, credit || '', license || null])
  const imageId = imageIdResult.rows[0].id
  const priorTemplatePrimary = asset.template_id !== 'feed-thumbnail' && (await q(client,
    "SELECT 1 FROM quote_social_cards WHERE quote_id=$1::uuid AND template_id=$2 AND is_primary=true AND status='ready' AND id<>$3::uuid LIMIT 1",
    [asset.quote_id, asset.template_id, assetId])).rows.length > 0
  const anyOtherReadyPrimary = asset.template_id !== 'feed-thumbnail' && (await q(client,
    "SELECT 1 FROM quote_social_cards WHERE quote_id=$1::uuid AND template_id<>'feed-thumbnail' AND is_primary=true AND status='ready' AND id<>$2::uuid LIMIT 1",
    [asset.quote_id, assetId])).rows.length > 0
  const shouldBePrimary = asset.template_id !== 'feed-thumbnail' && (asset.is_primary || priorTemplatePrimary
    || (asset.template_id === 'editorial-photograph' && !anyOtherReadyPrimary))
  await q(client, `UPDATE quote_social_cards SET status='stale',is_primary=false,updated_at=now()
    WHERE quote_id=$1::uuid AND template_id=$2 AND id<>$3::uuid AND status='ready'`, [asset.quote_id, asset.template_id, assetId])
  if (shouldBePrimary) await q(client, "UPDATE quote_social_cards SET is_primary=false,updated_at=now() WHERE quote_id=$1::uuid AND template_id <> 'feed-thumbnail'", [asset.quote_id])
  await q(client, `UPDATE quote_social_cards SET image_id=$2::uuid,width=$3,height=$4,status='ready',progress=100,error=NULL,is_primary=$5,updated_at=now()
    WHERE id=$1::uuid`, [assetId, imageId, image.width, image.height, shouldBePrimary])
  if (asset.template_id === 'feed-thumbnail') {
    await q(client, 'UPDATE quotes SET feed_thumbnail_image_id=$2::uuid WHERE id=$1::uuid', [asset.quote_id, imageId])
  } else if (shouldBePrimary) {
    await q(client, 'UPDATE quotes SET card_image_id=$2::uuid WHERE id=$1::uuid', [asset.quote_id, imageId])
  }
  return { imageId, oldImageId: asset.image_id || null, stale: false }
})

export const setPrimaryVisualAsset = async (quoteId, assetId) => withTransaction(async (client) => {
  await q(client, 'SELECT id FROM quotes WHERE id=$1::uuid FOR UPDATE', [quoteId])
  const asset = one(await q(client, `SELECT id,image_id FROM quote_social_cards WHERE id=$1::uuid AND quote_id=$2::uuid
    AND status='ready' AND template_id <> 'feed-thumbnail' FOR UPDATE`, [assetId, quoteId]))
  if (!asset?.image_id) return null
  await q(client, "UPDATE quote_social_cards SET is_primary=false,updated_at=now() WHERE quote_id=$1::uuid AND template_id <> 'feed-thumbnail'", [quoteId])
  await q(client, 'UPDATE quote_social_cards SET is_primary=true,updated_at=now() WHERE id=$1::uuid', [assetId])
  await q(client, 'UPDATE quotes SET card_image_id=$2::uuid WHERE id=$1::uuid', [quoteId, asset.image_id])
  return { id: assetId, imageId: asset.image_id }
})

export const deleteVisualAssetRecord = async (quoteId, assetId) => withTransaction(async (client) => {
  await q(client, 'SELECT id FROM quotes WHERE id=$1::uuid FOR UPDATE', [quoteId])
  const asset = one(await q(client, `SELECT sc.id,sc.image_id AS "imageId",sc.template_id AS "templateId",i.r2_key AS key
    FROM quote_social_cards sc LEFT JOIN images i ON i.id=sc.image_id
    WHERE sc.id=$1::uuid AND sc.quote_id=$2::uuid FOR UPDATE OF sc`, [assetId, quoteId]))
  if (!asset) return null
  await q(client, 'DELETE FROM quote_social_cards WHERE id=$1::uuid', [assetId])
  if (asset.imageId) {
    await q(client, 'UPDATE quotes SET card_image_id=NULL WHERE id=$1::uuid AND card_image_id=$2::uuid', [quoteId, asset.imageId])
    await q(client, 'UPDATE quotes SET feed_thumbnail_image_id=NULL WHERE id=$1::uuid AND feed_thumbnail_image_id=$2::uuid', [quoteId, asset.imageId])
    const refs = await q(client, `SELECT 1 FROM quotes WHERE speaker_photo_id=$1::uuid OR context_image_id=$1::uuid OR card_image_id=$1::uuid OR feed_thumbnail_image_id=$1::uuid
      UNION ALL SELECT 1 FROM speaker_photos WHERE image_id=$1::uuid UNION ALL SELECT 1 FROM quote_social_cards WHERE image_id=$1::uuid LIMIT 1`, [asset.imageId])
    if (!refs.rows.length) await q(client, 'DELETE FROM images WHERE id=$1::uuid', [asset.imageId])
    else asset.key = null
  }
  return asset
})

export const detachUnreferencedImage = async (imageId) => withTransaction(async (client) => {
  const image = one(await q(client, 'SELECT r2_key FROM images WHERE id=$1::uuid FOR UPDATE', [imageId]))
  if (!image) return null
  const refs = await q(client, `SELECT 1 FROM quotes WHERE speaker_photo_id=$1::uuid OR context_image_id=$1::uuid OR card_image_id=$1::uuid OR feed_thumbnail_image_id=$1::uuid
    UNION ALL SELECT 1 FROM speaker_photos WHERE image_id=$1::uuid UNION ALL SELECT 1 FROM quote_social_cards WHERE image_id=$1::uuid LIMIT 1`, [imageId])
  if (refs.rows.length) return null
  await q(client, 'DELETE FROM images WHERE id=$1::uuid', [imageId])
  return image.r2_key
})
