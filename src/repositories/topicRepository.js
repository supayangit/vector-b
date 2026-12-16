import { query } from '../config/pg.js'

// One query supplies every active category and its related active tags. Tag
// ranking uses actual published, non-fake quote activity instead of legacy
// video usage counters.
export const listTopicSections = async () => {
  const { rows } = await query(`
    WITH tag_news AS (
      SELECT qt.tag_id,
        COUNT(*) FILTER (WHERE q.published_at >= NOW() - INTERVAL '30 days')::int AS recent_news_count,
        COUNT(*)::int AS total_news_count
      FROM quote_tags qt
      JOIN quotes q ON q.id = qt.quote_id
      WHERE q.status = 'published'
        AND COALESCE(lower(btrim(q.verification)), '') <> 'fake'
      GROUP BY qt.tag_id
    )
    SELECT c.id::text AS id, c.name, c.slug,
      COALESCE(jsonb_agg(jsonb_build_object(
        'id', t.id::text,
        'name', t.name,
        'slug', t.slug,
        'recentNewsCount', COALESCE(tn.recent_news_count, 0),
        'totalNewsCount', COALESCE(tn.total_news_count, 0)
      ) ORDER BY
        CASE WHEN COALESCE(tn.total_news_count, 0) > 0 THEN 0 ELSE 1 END,
        COALESCE(tn.recent_news_count, 0) DESC,
        COALESCE(tn.total_news_count, 0) DESC,
        lower(t.name), t.id
      ) FILTER (WHERE t.id IS NOT NULL), '[]'::jsonb) AS tags
    FROM categories c
    LEFT JOIN category_tags ct ON ct.category_id = c.id
    LEFT JOIN tags t ON t.id = ct.tag_id AND t.is_active = true
    LEFT JOIN tag_news tn ON tn.tag_id = t.id
    WHERE c.is_active = true
    GROUP BY c.id
    ORDER BY c.created_at DESC, c.id DESC
  `)
  return rows
}
