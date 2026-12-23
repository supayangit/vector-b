import { query } from '../config/pg.js'

export const postDashboardMetrics = async ({ weekStart, nextWeekStart, monthStart, nextMonthStart }) => {
  const { rows } = await query(`
    SELECT
      (SELECT count(*)::int FROM quotes) AS total_posts,
      (SELECT COALESCE(sum(read_count), 0)::bigint FROM quotes WHERE status='published') AS total_reads,
      (SELECT count(*)::int FROM quote_likes l JOIN quotes q ON q.id=l.quote_id WHERE q.status='published') AS total_likes,
      (SELECT count(*)::int FROM post_comments c JOIN quotes q ON q.id=c.quote_id WHERE q.status='published' AND c.status='visible') AS total_comments,
      (SELECT count(*)::int FROM quotes WHERE status='published' AND published_at >= $1 AND published_at < $2) AS this_week,
      (SELECT count(*)::int FROM quotes WHERE status='published' AND published_at >= $3 AND published_at < $4) AS this_month
  `, [weekStart, nextWeekStart, monthStart, nextMonthStart])
  return rows[0] || { total_posts: 0, total_reads: 0, total_likes: 0, total_comments: 0, this_week: 0, this_month: 0 }
}

export const postStatusBuckets = async () => {
  const { rows } = await query(`SELECT status, count(*)::int AS count FROM quotes GROUP BY status`)
  return rows
}
