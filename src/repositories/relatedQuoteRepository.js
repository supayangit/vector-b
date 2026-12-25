import { query } from '../config/pg.js'
import { getPublicRecommendedQuotesByIds } from './quoteRepository.js'

export const RELATED_QUOTE_IDS_SQL = `
  WITH current_post AS (
    SELECT q.id, q.category_id, q.speaker_id,
      COALESCE((
        SELECT array_agg(qt.tag_id)
        FROM quote_tags qt
        WHERE qt.quote_id = q.id
      ), ARRAY[]::text[]) AS tag_ids,
      ARRAY(
        SELECT DISTINCT term
        FROM regexp_split_to_table(
          lower(concat_ws(' ', q.headline, q.quote_original, q.quote_translated, q.context)),
          '[[:space:][:punct:]।]+'
        ) AS words(term)
        WHERE length(term) >= 4
          AND term NOT IN ('about','after','again','also','because','before','being','could','from','have','into','more','most','other','should','some','than','that','their','there','these','they','this','those','through','under','were','what','when','where','which','while','with','would')
      ) AS topic_terms
    FROM quotes q
    WHERE q.id = $1::uuid
      AND q.status = 'published'
      AND COALESCE(lower(btrim(q.verification)), '') <> 'fake'
  ), scored AS (
    SELECT candidate.id,
      candidate.published_at,
      candidate.category_id = current_post.category_id AS same_category,
      candidate.speaker_id = current_post.speaker_id AS same_speaker,
      (
        SELECT count(*)::int
        FROM quote_tags candidate_tag
        WHERE candidate_tag.quote_id = candidate.id
          AND candidate_tag.tag_id = ANY(current_post.tag_ids)
      ) AS shared_tag_count,
      (
        SELECT count(DISTINCT term)::int
        FROM regexp_split_to_table(
          lower(concat_ws(' ', candidate.headline, candidate.quote_original, candidate.quote_translated, candidate.context)),
          '[[:space:][:punct:]।]+'
        ) AS words(term)
        WHERE length(term) >= 4 AND term = ANY(current_post.topic_terms)
      ) AS shared_topic_term_count
    FROM quotes candidate
    CROSS JOIN current_post
    WHERE candidate.id <> current_post.id
      AND candidate.status = 'published'
      AND COALESCE(lower(btrim(candidate.status)), '') NOT IN ('fake', 'retracted')
      AND COALESCE(lower(btrim(candidate.verification)), '') <> 'fake'
  ), ranked AS (
    SELECT id, published_at,
      CASE
        WHEN same_category AND shared_tag_count >= 2 THEN 1
        WHEN same_category OR shared_tag_count >= 2 THEN 2
        WHEN same_speaker OR shared_tag_count = 1 THEN 3
        WHEN shared_topic_term_count >= 2 THEN 4
        ELSE 5
      END AS priority,
      CASE
        WHEN same_category AND shared_tag_count >= 2 THEN shared_tag_count
        WHEN same_category OR shared_tag_count >= 2 THEN (CASE WHEN same_category THEN 100 ELSE 0 END) + shared_tag_count
        WHEN same_speaker OR shared_tag_count = 1 THEN (CASE WHEN same_speaker THEN 10 ELSE 0 END) + shared_tag_count
        WHEN shared_topic_term_count >= 2 THEN shared_topic_term_count
        ELSE 0
      END AS score
    FROM scored
  )
  SELECT id
  FROM ranked
  ORDER BY priority ASC, score DESC, published_at DESC NULLS LAST, id DESC
  LIMIT $2::int
`

export const buildRelatedQuoteIdsQuery = (quoteId, requestedLimit = 16) => {
  const parsed = Number.parseInt(requestedLimit, 10)
  const limit = Number.isInteger(parsed) && parsed > 0 ? Math.min(16, parsed) : 16
  return { text: RELATED_QUOTE_IDS_SQL, values: [quoteId, limit], limit }
}

export const orderRelatedQuotesByRankedIds = (rankedIds, hydratedQuotes, limit = 16) => {
  const byId = new Map((Array.isArray(hydratedQuotes) ? hydratedQuotes : [])
    .map((quote) => [String(quote?.id || quote?._id || ''), quote])
    .filter(([id]) => id))
  const seen = new Set()
  const ordered = []
  for (const rawId of Array.isArray(rankedIds) ? rankedIds : []) {
    const id = String(rawId || '')
    if (!id || seen.has(id) || !byId.has(id)) continue
    seen.add(id)
    ordered.push(byId.get(id))
    if (ordered.length >= Math.min(16, Math.max(1, limit))) break
  }
  return ordered
}

export const listRelatedQuotes = async (quoteId, requestedLimit = 16) => {
  const { text, values, limit } = buildRelatedQuoteIdsQuery(quoteId, requestedLimit)
  const { rows } = await query(text, values)
  const rankedIds = rows.map((row) => String(row.id))
  if (!rankedIds.length) return []
  const hydratedQuotes = await getPublicRecommendedQuotesByIds(rankedIds)
  return orderRelatedQuotesByRankedIds(rankedIds, hydratedQuotes, limit)
}
