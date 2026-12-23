import { db, idString, pageOptions, requiredText } from './contentRepositoryUtils.js'

export const listPostComments = async ({ quoteId, userId = null, anonymousId = null, page = 1, limit = 20 }, executor) => {
  const p = pageOptions({ page, limit }, 100)
  const params = [idString(quoteId, 'quoteId'), userId, anonymousId]
  const [{ rows: total }, { rows }] = await Promise.all([
    db(executor).query("SELECT count(*)::int AS count FROM post_comments WHERE quote_id=$1::uuid AND status='visible'", [params[0]]),
    db(executor).query(`SELECT c.id,c.quote_id AS "quoteId",c.text,c.status,c.is_anonymized AS "isAnonymized",c.created_at AS "createdAt",
      CASE WHEN c.is_anonymized THEN NULL ELSE jsonb_build_object('id',u.id,'name',u.name,'image',u.image) END AS author,
      (SELECT count(*)::int FROM post_comment_loves l WHERE l.comment_id=c.id) AS "loveCount",
      CASE WHEN $2::text IS NOT NULL THEN EXISTS(SELECT 1 FROM post_comment_loves l WHERE l.comment_id=c.id AND l.user_id=$2)
       WHEN $3::uuid IS NOT NULL THEN EXISTS(SELECT 1 FROM post_comment_loves l WHERE l.comment_id=c.id AND l.anonymous_id=$3::uuid) ELSE false END AS "isLoved"
      FROM post_comments c LEFT JOIN "user" u ON u.id=c.user_id
      WHERE c.quote_id=$1::uuid AND c.status='visible' ORDER BY c.created_at DESC,c.id DESC LIMIT $4 OFFSET $5`, [params[0], userId, anonymousId, p.limit, p.skip]),
  ])
  return { items: rows, total: total[0].count, page: p.page, limit: p.limit }
}

export const createPostComment = async ({ quoteId, userId = null, anonymousId = null, text }, executor) => {
  const { rows } = await db(executor).query(`INSERT INTO post_comments(quote_id,user_id,anonymous_id,text)
    SELECT $1::uuid,$2,$3::uuid,$4 WHERE EXISTS(SELECT 1 FROM quotes WHERE id=$1::uuid AND status='published')
    RETURNING id,quote_id AS "quoteId",text,status,is_anonymized AS "isAnonymized",created_at AS "createdAt"`,
  [idString(quoteId, 'quoteId'), userId, anonymousId, requiredText(text, 'text', { max: 2000 })])
  if (!rows[0]) throw Object.assign(new Error('Published post not found'), { statusCode: 404 })
  return rows[0]
}

export const setPostCommentLove = async ({ quoteId, commentId, userId = null, anonymousId = null, loved }, executor) => {
  const values = [idString(quoteId, 'quoteId'), idString(commentId, 'commentId')]
  const owner = userId ? (values.push(userId), `user_id=$3`) : (values.push(anonymousId), `anonymous_id=$3::uuid`)
  if (loved) await db(executor).query(`INSERT INTO post_comment_loves(comment_id,user_id,anonymous_id)
    SELECT c.id,$4,$5::uuid FROM post_comments c JOIN quotes q ON q.id=c.quote_id
    WHERE c.id=$2::uuid AND c.quote_id=$1::uuid AND c.status='visible' AND q.status='published'
    ON CONFLICT DO NOTHING`, [values[0], values[1], values[2], userId, anonymousId])
  else await db(executor).query(`DELETE FROM post_comment_loves l USING post_comments c,quotes q WHERE l.comment_id=c.id AND c.quote_id=q.id AND c.id=$2::uuid AND c.quote_id=$1::uuid AND q.status='published' AND l.${owner}`, values)
  const { rows } = await db(executor).query(`SELECT count(*)::int AS "loveCount",EXISTS(SELECT 1 FROM post_comment_loves WHERE comment_id=$2::uuid AND ${owner}) AS "isLoved"
    FROM post_comment_loves l JOIN post_comments c ON c.id=l.comment_id JOIN quotes q ON q.id=c.quote_id
    WHERE c.id=$2::uuid AND c.quote_id=$1::uuid AND c.status='visible' AND q.status='published'`, values)
  if (!rows[0]) throw Object.assign(new Error('Published post comment not found'), { statusCode: 404 })
  return rows[0]
}
