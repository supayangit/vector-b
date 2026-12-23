import { withTransaction } from '../config/pg.js'
import { db, pageOptions } from './contentRepositoryUtils.js'
import { getPublicQuotesByIds } from './quoteRepository.js'

export const lockAvailableQuote = async (quoteId, executor) => {
  const { rows } = await db(executor).query("SELECT id FROM quotes WHERE id=$1::uuid AND status='published' FOR UPDATE", [quoteId])
  return rows[0] || null
}

export const isQuoteAvailable = async (quoteId) => {
  const { rows } = await db().query("SELECT 1 FROM quotes WHERE id=$1::uuid AND status='published'", [quoteId])
  return Boolean(rows[0])
}

export const mergeAnonymousQuoteLikes = async (anonymousId, userId, executor) => {
  if (!executor) return withTransaction((client) => mergeAnonymousQuoteLikes(anonymousId, userId, client))
  await db(executor).query('SELECT pg_advisory_xact_lock(hashtextextended($1, 7319))', [`quote-guest:${anonymousId}`])
  await db(executor).query(`INSERT INTO quote_likes(id,quote_id,user_id)
    SELECT gen_random_uuid(),quote_id,$2 FROM quote_likes WHERE anonymous_id=$1::uuid
    ON CONFLICT (quote_id,user_id) WHERE user_id IS NOT NULL DO NOTHING`, [anonymousId, userId])
  await db(executor).query('DELETE FROM quote_likes WHERE anonymous_id=$1::uuid', [anonymousId])
}

export const getQuoteInteractionState = async ({ quoteId, userId = null, anonymousId = null }, executor) => {
  const { rows } = await db(executor).query(`SELECT count(*)::int AS "likeCount",
    CASE WHEN $2::text IS NOT NULL THEN EXISTS(SELECT 1 FROM quote_likes WHERE quote_id=$1::uuid AND user_id=$2)
      WHEN $3::uuid IS NOT NULL THEN EXISTS(SELECT 1 FROM quote_likes WHERE quote_id=$1::uuid AND anonymous_id=$3::uuid)
      ELSE false END AS "isLiked",
    CASE WHEN $2::text IS NOT NULL THEN EXISTS(SELECT 1 FROM quote_saves WHERE quote_id=$1::uuid AND user_id=$2)
      ELSE false END AS "isSaved"
    FROM quote_likes WHERE quote_id=$1::uuid`, [quoteId, userId, anonymousId])
  return rows[0]
}

export const writeQuoteLikeState = async ({ quoteId, userId = null, anonymousId = null, liked }, executor) => {
  const id = userId ? userId : anonymousId
  if (liked) {
    if (userId) {
      await db(executor).query(`INSERT INTO quote_likes(id,quote_id,user_id) VALUES(gen_random_uuid(),$1::uuid,$2)
        ON CONFLICT (quote_id,user_id) WHERE user_id IS NOT NULL DO NOTHING`, [quoteId, id])
    } else {
      await db(executor).query(`INSERT INTO quote_likes(id,quote_id,anonymous_id) VALUES(gen_random_uuid(),$1::uuid,$2::uuid)
        ON CONFLICT (quote_id,anonymous_id) WHERE anonymous_id IS NOT NULL DO NOTHING`, [quoteId, id])
    }
  } else if (userId) {
    await db(executor).query('DELETE FROM quote_likes WHERE quote_id=$1::uuid AND user_id=$2', [quoteId, id])
  } else {
    await db(executor).query('DELETE FROM quote_likes WHERE quote_id=$1::uuid AND anonymous_id=$2::uuid', [quoteId, id])
  }
}

export const writeQuoteSaveState = async ({ quoteId, userId, saved }, executor) => {
  if (saved) {
    await db(executor).query(`INSERT INTO quote_saves(id,quote_id,user_id) VALUES(gen_random_uuid(),$1::uuid,$2)
      ON CONFLICT(user_id,quote_id) DO NOTHING`, [quoteId, userId])
  } else {
    await db(executor).query('DELETE FROM quote_saves WHERE quote_id=$1::uuid AND user_id=$2', [quoteId, userId])
  }
}

export const listQuoteLibrary = async ({ userId, type, page = 1, limit = 12 } = {}, executor) => {
  const options = pageOptions({ page, limit }, 100)
  const table = type === 'saved' ? 'quote_saves' : 'quote_likes'
  const countResult = await db(executor).query(`SELECT count(*)::int AS total FROM ${table} WHERE user_id=$1`, [userId])
  const { rows } = await db(executor).query(`SELECT quote_id AS id,created_at AS "createdAt" FROM ${table}
    WHERE user_id=$1 ORDER BY created_at DESC,quote_id DESC LIMIT $2 OFFSET $3`, [userId, options.limit, options.skip])
  const ids = rows.map((row) => String(row.id))
  const quotes = ids.length ? await getPublicQuotesByIds(ids) : []
  const byId = new Map(quotes.map((quote) => [String(quote.id), quote]))
  return {
    quotes: ids.map((id) => byId.get(id)).filter(Boolean),
    total: countResult.rows[0].total,
    page: options.page,
    limit: options.limit,
  }
}
