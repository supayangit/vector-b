import { query } from '../config/pg.js'
import { FEED_THUMBNAIL_TEMPLATE_VERSION, SOCIAL_TEMPLATE_VERSION } from '../services/image/visualAssetVersions.js'
import { feedThumbnailSourceIsCurrentSql, socialCardSourceIsCurrentSql } from './quoteVisualSourceSql.js'

export const QUOTE_SELECT = `
  SELECT
    q.id,
    q.slug,
    q.headline,
    q.quote_original AS original_quote,
    q.quote_translated AS translated_quote,
    q.original_lang AS language,
    q.context,
    json_build_object(
      'slug', s.slug,
      'name', s.name,
      'name_bn', s.name_bn,
      'role', q.speaker_role
    ) AS speaker,
    json_build_object('slug', c.slug, 'name', c.name) AS category,
    COALESCE(tag_data.tags, '[]'::json) AS tags,
    speaker_image.image AS speaker_photo,
    context_image.image AS context_photo,
    card_image.image AS card_image,
    feed_image.image AS feed_thumbnail,
    q.article_composite_layout,
    COALESCE(social_cards.cards, '[]'::json) AS social_cards,
    q.context_caption,
    q.said_at,
    q.said_where,
    q.source_url,
    q.source_type,
    q.archive_url,
    q.verification,
    q.checked_by,
    q.status,
    q.is_lead,
    q.read_count,
    q.share_count,
    q.published_at,
    linked_video.video
  FROM quotes q
  JOIN speakers s ON s.id = q.speaker_id
  JOIN categories c ON c.id = q.category_id
  LEFT JOIN LATERAL (
    SELECT json_agg(json_build_object('slug', t.slug, 'name', t.name) ORDER BY t.name) AS tags
    FROM quote_tags qt
    JOIN tags t ON t.id = qt.tag_id
    WHERE qt.quote_id = q.id
  ) tag_data ON TRUE
  LEFT JOIN LATERAL (
    SELECT json_build_object('key', i.r2_key, 'alt', i.alt_text, 'credit', i.credit, 'width', i.width, 'height', i.height) AS image
    FROM images i WHERE i.id = q.speaker_photo_id
  ) speaker_image ON TRUE
  LEFT JOIN LATERAL (
    SELECT json_build_object('key', i.r2_key, 'alt', q.headline, 'credit', i.credit, 'width', i.width, 'height', i.height) AS image
    FROM images i WHERE i.id = q.context_image_id
  ) context_image ON TRUE
  LEFT JOIN LATERAL (
    SELECT json_build_object('key', i.r2_key, 'alt', q.headline, 'credit', i.credit, 'width', i.width, 'height', i.height) AS image
    FROM images i WHERE i.id = q.card_image_id AND EXISTS (
      SELECT 1 FROM quote_social_cards sc WHERE sc.quote_id=q.id AND sc.image_id=i.id
        AND sc.template_id <> 'feed-thumbnail' AND sc.status='ready'
        AND sc.template_version <= ${SOCIAL_TEMPLATE_VERSION} AND ${socialCardSourceIsCurrentSql('sc', 'q', 's')}
    )
  ) card_image ON TRUE
  LEFT JOIN LATERAL (
      SELECT json_build_object('key', i.r2_key, 'alt', q.headline, 'credit', i.credit, 'width', i.width, 'height', i.height) AS image
    FROM images i WHERE i.id = q.feed_thumbnail_image_id AND EXISTS (
      SELECT 1 FROM quote_social_cards sc WHERE sc.quote_id=q.id AND sc.template_id='feed-thumbnail'
        AND sc.status='ready' AND sc.template_version <= ${FEED_THUMBNAIL_TEMPLATE_VERSION} AND sc.image_id=i.id
        AND ${feedThumbnailSourceIsCurrentSql('sc', 'q')}
    )
  ) feed_image ON TRUE
  LEFT JOIN LATERAL (
    SELECT json_agg(json_build_object('id', current_card.id, 'templateId', current_card.template_id, 'version', current_card.template_version,
      'status', current_card.status, 'width', current_card.width, 'height', current_card.height, 'primary', current_card.is_primary,
      'key', current_card.r2_key, 'alt', q.headline) ORDER BY current_card.is_primary DESC, current_card.template_id) AS cards
    FROM (
      SELECT DISTINCT ON (sc.template_id) sc.id,sc.template_id,sc.template_version,sc.status,sc.width,sc.height,sc.is_primary,
        i.r2_key, i.alt_text, sc.created_at
      FROM quote_social_cards sc JOIN images i ON i.id=sc.image_id
      WHERE sc.quote_id=q.id AND sc.template_id <> 'feed-thumbnail' AND sc.template_version <= ${SOCIAL_TEMPLATE_VERSION}
        AND sc.status='ready' AND ${socialCardSourceIsCurrentSql('sc', 'q', 's')}
      ORDER BY sc.template_id,sc.template_version DESC,sc.created_at DESC
    ) current_card
  ) social_cards ON TRUE
  LEFT JOIN LATERAL (
    SELECT json_build_object('id', v.id, 'slug', v.slug, 'title', v.title, 'status', v.status,
      'duration', v.duration, 'thumbnailUrl', v.thumbnail_url, 'hlsMasterUrl', v.hls_master_url) AS video
    FROM videos v
    WHERE v.quote_id = q.id AND q.status = 'published' AND v.status IN ('ready','published')
    LIMIT 1
  ) linked_video ON TRUE
`

const FILTERS = `
  q.status = 'published'
  AND ($1::text IS NULL OR c.slug = $1)
  AND ($2::text IS NULL OR EXISTS (
    SELECT 1 FROM quote_tags qtf JOIN tags tf ON tf.id = qtf.tag_id
    WHERE qtf.quote_id = q.id AND tf.slug = $2
  ))
  AND ($3::text IS NULL OR s.slug = $3)
  AND ($4::text IS NULL OR
    strpos(lower(COALESCE(q.headline, '')), lower($4)) > 0 OR
    strpos(lower(COALESCE(q.quote_original, '')), lower($4)) > 0 OR
    strpos(lower(COALESCE(q.quote_translated, '')), lower($4)) > 0 OR
    strpos(lower(COALESCE(s.name, '')), lower($4)) > 0
  )
`

export const listPublishedQuotes = async ({ category, tag, speaker, q, limit, offset }) => {
  const params = [category, tag, speaker, q]
  const [itemsResult, countResult] = await Promise.all([
    query(`${QUOTE_SELECT} WHERE ${FILTERS} ORDER BY q.published_at DESC NULLS LAST, q.id DESC LIMIT $5 OFFSET $6`, [...params, limit, offset]),
    query(`
      SELECT count(*)::int AS total
      FROM quotes q
      JOIN speakers s ON s.id = q.speaker_id
      JOIN categories c ON c.id = q.category_id
      WHERE ${FILTERS}
    `, params),
  ])

  return { quotes: itemsResult.rows, total: countResult.rows[0].total }
}

export const getPublicSpeakerProfile = async (slug) => {
  const result = await query(`
    SELECT s.slug,s.name,s.name_bn AS "nameBn",s.role,
      sp.image_id AS "photoId",sp.is_default AS "isDefault",sp.created_at AS "photoCreatedAt",
      i.r2_key AS "storageKey",i.alt_text AS alt,i.width,i.height
    FROM speakers s
    LEFT JOIN speaker_photos sp ON sp.speaker_id=s.id
    LEFT JOIN images i ON i.id=sp.image_id
    WHERE s.slug=$1 AND EXISTS (SELECT 1 FROM quotes q WHERE q.speaker_id=s.id AND q.status='published')
    ORDER BY sp.is_default DESC NULLS LAST,sp.created_at DESC NULLS LAST,sp.image_id DESC NULLS LAST`, [slug])
  if (!result.rows.length) return null
  const first = result.rows[0]
  const photos = result.rows.filter((row) => row.photoId).map((row) => ({
    storageKey: row.storageKey,
    alt: row.alt,
    width: row.width,
    height: row.height,
    isDefault: row.isDefault,
  }))
  return {
    slug: first.slug,
    name: first.name,
    nameBn: first.nameBn,
    role: first.role,
    photos,
  }
}

export const getLeadQuoteSlug = async () => {
  const result = await query(`
    SELECT slug
    FROM quotes
    WHERE status = 'published'
      AND COALESCE(lower(btrim(verification)), '') <> 'fake'
      AND COALESCE(lower(btrim(status)), '') <> 'fake'
    ORDER BY (is_lead IS TRUE) DESC, published_at DESC NULLS LAST, id DESC
    LIMIT 1
  `)
  return result.rows[0]?.slug ?? null
}

export const getPublicQuoteBySlug = async (slug) => {
  const result = await query(`${QUOTE_SELECT} WHERE q.slug = $1 AND q.status IN ('published', 'retracted')`, [slug])
  if (!result.rows[0]) return null

  const corrections = await query(
    'SELECT note, created_at FROM corrections WHERE quote_id = (SELECT id FROM quotes WHERE slug = $1) ORDER BY created_at ASC, id ASC',
    [slug]
  )
  return { ...result.rows[0], corrections: corrections.rows }
}

export const getPublicQuoteById = async (id) => {
  const result = await query(`${QUOTE_SELECT} WHERE q.id = $1::uuid AND q.status IN ('published', 'retracted')`, [id])
  if (!result.rows[0]) return null

  const corrections = await query(
    'SELECT note, created_at FROM corrections WHERE quote_id = $1::uuid ORDER BY created_at ASC, id ASC',
    [id]
  )
  return { ...result.rows[0], corrections: corrections.rows }
}

export const getPublicQuotesByIds = async (ids) => {
  if (!Array.isArray(ids) || ids.length === 0) return []
  const result = await query(`${QUOTE_SELECT} WHERE q.id=ANY($1::uuid[]) AND q.status='published'`, [ids])
  return result.rows
}

// Recommendation hydration rechecks both publication and fake-verification
// eligibility so a stale Redis snapshot can never surface an ineligible post.
export const getPublicRecommendedQuotesByIds = async (ids) => {
  if (!Array.isArray(ids) || ids.length === 0) return []
  const result = await query(`${QUOTE_SELECT}
    WHERE q.id=ANY($1::uuid[]) AND q.status='published'
      AND COALESCE(lower(btrim(q.verification)), '') <> 'fake'`, [ids])
  return result.rows
}
