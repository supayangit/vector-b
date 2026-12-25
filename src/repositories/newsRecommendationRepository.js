import { query } from '../config/pg.js'

const PUBLIC_QUOTE_FILTER = `q.status = 'published'
  AND COALESCE(lower(btrim(q.verification)), '') <> 'fake'`

// Reads only preference rows that belong to the current visitor. Likes are
// available to guests through the signed cookie UUID; saves are user-only.
export const listNewsPreferenceInteractions = async ({ userId = null, anonymousId = null } = {}) => {
  const { rows } = await query(`
    WITH interactions AS (
      SELECT quote_id, created_at FROM quote_likes
      WHERE ($1::text IS NOT NULL AND user_id=$1)
         OR ($2::uuid IS NOT NULL AND anonymous_id=$2::uuid)
      UNION ALL
      SELECT quote_id, created_at FROM quote_saves WHERE $1::text IS NOT NULL AND user_id=$1
    ), latest AS (
      SELECT quote_id, max(created_at) AS occurred_at FROM interactions GROUP BY quote_id
    )
    SELECT q.id, c.slug AS "categorySlug", latest.occurred_at AS "occurredAt",
      COALESCE(tag_data.slugs, ARRAY[]::text[]) AS "tagSlugs"
    FROM latest
    JOIN quotes q ON q.id=latest.quote_id AND ${PUBLIC_QUOTE_FILTER}
    LEFT JOIN categories c ON c.id=q.category_id
    LEFT JOIN LATERAL (
      SELECT array_agg(t.slug ORDER BY t.slug) AS slugs
      FROM quote_tags qt JOIN tags t ON t.id=qt.tag_id WHERE qt.quote_id=q.id
    ) tag_data ON TRUE
    ORDER BY latest.occurred_at DESC, q.id DESC
    LIMIT 200`, [userId, anonymousId])
  return rows
}

// Build a bounded pool from fresh, globally popular, and preference-adjacent
// published stories. Engagement counts are global; they are not joined to a
// visitor identity. Seven-day event counts provide a real recent-activity
// signal without pretending read/share events are personalized.
export const listNewsRecommendationCandidates = async ({
  categorySlugs = [],
  tagSlugs = [],
  candidateSourceSize = 300,
  candidatePoolSize = 600,
} = {}) => {
  const { rows } = await query(`
    WITH eligible AS (
      SELECT q.id, q.category_id, c.slug AS category_slug, q.published_at,
        q.read_count, q.share_count,
        (SELECT count(*)::int FROM quote_likes l WHERE l.quote_id=q.id) AS like_count
      FROM quotes q
      LEFT JOIN categories c ON c.id=q.category_id
      WHERE ${PUBLIC_QUOTE_FILTER}
    ),
    fresh_ids AS (
      SELECT id FROM eligible ORDER BY published_at DESC NULLS LAST, id DESC LIMIT $3
    ),
    popular_ids AS (
      SELECT id FROM eligible
      ORDER BY read_count + share_count * 3 + like_count * 5 DESC,
        published_at DESC NULLS LAST, id DESC LIMIT $3
    ),
    affinity_ids AS (
      SELECT e.id FROM eligible e
      WHERE e.category_slug=ANY($1::text[])
        OR EXISTS (
          SELECT 1 FROM quote_tags qt JOIN tags t ON t.id=qt.tag_id
          WHERE qt.quote_id=e.id AND t.slug=ANY($2::text[])
        )
      ORDER BY e.published_at DESC NULLS LAST, e.id DESC LIMIT $3
    ),
    selected_ids AS (
      SELECT id FROM (
        SELECT id FROM fresh_ids UNION ALL
        SELECT id FROM popular_ids UNION ALL
        SELECT id FROM affinity_ids
      ) sources GROUP BY id ORDER BY id DESC LIMIT $4
    )
    SELECT e.id, e.category_slug AS "categorySlug", e.published_at AS "publishedAt",
      e.read_count AS "readCount", e.share_count AS "shareCount", e.like_count AS "likeCount",
      COALESCE(recent.reads, 0)::int AS "recentReadCount",
      COALESCE(recent.shares, 0)::int AS "recentShareCount",
      COALESCE(recent.likes, 0)::int AS "recentLikeCount",
      COALESCE(tag_data.slugs, ARRAY[]::text[]) AS "tagSlugs"
    FROM selected_ids s JOIN eligible e ON e.id=s.id
    LEFT JOIN LATERAL (
      SELECT
        (SELECT count(*)::int FROM quote_read_events r WHERE r.quote_id=e.id AND r.created_at >= now() - interval '7 days') AS reads,
        (SELECT count(*)::int FROM quote_share_events sh WHERE sh.quote_id=e.id AND sh.created_at >= now() - interval '7 days') AS shares,
        (SELECT count(*)::int FROM quote_likes l WHERE l.quote_id=e.id AND l.created_at >= now() - interval '7 days') AS likes
    ) recent ON TRUE
    LEFT JOIN LATERAL (
      SELECT array_agg(t.slug ORDER BY t.slug) AS slugs
      FROM quote_tags qt JOIN tags t ON t.id=qt.tag_id WHERE qt.quote_id=e.id
    ) tag_data ON TRUE
    ORDER BY e.published_at DESC NULLS LAST, e.id DESC`, [categorySlugs, tagSlugs, candidateSourceSize, candidatePoolSize])
  return rows
}
