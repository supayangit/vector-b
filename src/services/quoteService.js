import { CDN_BASE_URL } from '../config/env.js'
import { getLeadQuoteSlug, getPublicQuoteBySlug, listPublishedQuotes } from '../repositories/quoteRepository.js'

const imageWithUrl = (image) => {
  if (!image) return null
  const { key, ...metadata } = image
  return {
    url: key && CDN_BASE_URL ? `${CDN_BASE_URL.replace(/\/+$/, '')}/${key}` : null,
    ...metadata,
  }
}

const serializeQuote = (quote) => ({
  ...quote,
  speaker_photo: imageWithUrl(quote.speaker_photo),
  context_photo: imageWithUrl(quote.context_photo),
  card_image: imageWithUrl(quote.card_image),
})

export const getQuoteFeed = async ({ category = null, tag = null, speaker = null, q = null, limit = 12, page = 1 }) => {
  const result = await listPublishedQuotes({ category, tag, speaker, q, limit, offset: (page - 1) * limit })
  const totalPages = Math.ceil(result.total / limit)
  return {
    quotes: result.quotes.map(serializeQuote),
    pagination: {
      page,
      limit,
      totalItems: result.total,
      totalPages,
      hasNextPage: page < totalPages,
      hasPrevPage: page > 1,
    },
  }
}

export const getLeadQuote = async () => {
  const slug = await getLeadQuoteSlug()
  if (!slug) return null
  const quote = await getPublicQuoteBySlug(slug)
  return quote ? serializeQuote(quote) : null
}

export const getQuoteDetail = async (slug) => {
  const quote = await getPublicQuoteBySlug(slug)
  return quote ? serializeQuote(quote) : null
}
