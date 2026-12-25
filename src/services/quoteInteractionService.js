import { withTransaction } from '../config/pg.js'
import {
  getQuoteInteractionState,
  isQuoteAvailable,
  listQuoteLibrary,
  lockAvailableQuote,
  mergeAnonymousQuoteLikes,
  writeQuoteLikeState,
  writeQuoteSaveState,
} from '../repositories/quoteInteractionRepository.js'
import { imageWithUrl } from './quoteService.js'

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const invalid = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode })
const validQuoteId = (id) => {
  if (typeof id !== 'string' || !uuidPattern.test(id)) throw invalid('Invalid quote ID')
  return id
}
const serializeQuote = (quote) => ({
  ...quote,
  speaker_photo: imageWithUrl(quote.speaker_photo),
  context_photo: imageWithUrl(quote.context_photo),
  card_image: imageWithUrl(quote.card_image),
  feed_thumbnail: imageWithUrl(quote.feed_thumbnail),
  social_cards: (quote.social_cards || []).map(({ key, ...card }) => ({
    ...card,
    url: key ? imageWithUrl({ key })?.url : null,
  })),
})

export const getQuoteInteraction = async ({ quoteId, userId = null, anonymousId = null }) => {
  const id = validQuoteId(quoteId)
  if (!(await isQuoteAvailable(id))) throw invalid('Published quote not found', 404)
  const state = await getQuoteInteractionState({ quoteId: id, userId, anonymousId })
  return { quoteId: id, isLiked: Boolean(state.isLiked), likeCount: Number(state.likeCount), isSaved: Boolean(state.isSaved) }
}

export const setQuoteLike = async ({ quoteId, userId = null, anonymousId = null, liked }) => {
  const id = validQuoteId(quoteId)
  if (typeof liked !== 'boolean') throw invalid('liked must be a boolean')
  if (!liked) throw invalid('Unlike requests are not supported; likes are permanent')
  if (!userId && !anonymousId) throw invalid('Anonymous identity is required', 503)
  return withTransaction(async (client) => {
    if (!(await lockAvailableQuote(id, client))) throw invalid('Published quote not found', 404)
    if (userId && anonymousId) await mergeAnonymousQuoteLikes(anonymousId, userId, client)
    await writeQuoteLikeState({ quoteId: id, userId, anonymousId }, client)
    const state = await getQuoteInteractionState({ quoteId: id, userId, anonymousId }, client)
    return { quoteId: id, isLiked: Boolean(state.isLiked), likeCount: Number(state.likeCount), isSaved: Boolean(state.isSaved) }
  })
}

export const setQuoteSave = async ({ quoteId, userId, anonymousId = null, saved }) => {
  const id = validQuoteId(quoteId)
  if (!userId) throw invalid('Unauthorized: Please sign in to access this resource.', 401)
  if (typeof saved !== 'boolean') throw invalid('saved must be a boolean')
  return withTransaction(async (client) => {
    if (!(await lockAvailableQuote(id, client))) throw invalid('Published quote not found', 404)
    if (anonymousId) await mergeAnonymousQuoteLikes(anonymousId, userId, client)
    await writeQuoteSaveState({ quoteId: id, userId, saved }, client)
    const state = await getQuoteInteractionState({ quoteId: id, userId }, client)
    return { quoteId: id, isLiked: Boolean(state.isLiked), likeCount: Number(state.likeCount), isSaved: Boolean(state.isSaved) }
  })
}

export const getQuoteLibrary = async ({ userId, type = 'liked', page = 1, limit = 12 }) => {
  if (!userId) throw invalid('Unauthorized: Please sign in to access this resource.', 401)
  if (!['liked', 'saved'].includes(type)) throw invalid('type must be liked or saved')
  const result = await listQuoteLibrary({ userId, type, page, limit })
  const totalPages = Math.max(1, Math.ceil(result.total / result.limit))
  return {
    success: true,
    data: result.quotes.map(serializeQuote),
    pagination: {
      page: result.page, limit: result.limit, totalItems: result.total, totalPages,
      hasPrevPage: result.page > 1, hasNextPage: result.page < totalPages,
    },
  }
}
