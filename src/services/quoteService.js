import { CDN_BASE_URL } from '../config/env.js'
import { getLeadQuoteSlug, getPublicQuoteById as getPublicQuoteByIdRow, getPublicQuoteBySlug, getPublicSpeakerProfile as getPublicSpeakerProfileRow, listPublishedQuotes } from '../repositories/quoteRepository.js'
import { listRelatedQuotes } from '../repositories/relatedQuoteRepository.js'

export const imageWithUrl = (image) => {
  if (!image) return null
  const { key, ...metadata } = image
  return {
    url: key && CDN_BASE_URL ? `${CDN_BASE_URL.replace(/\/+$/, '')}/${key}` : null,
    ...metadata,
  }
}

export const serializeQuote = (quote) => ({
  ...quote,
  speaker_photo: imageWithUrl(quote.speaker_photo),
  context_photo: imageWithUrl(quote.context_photo),
  card_image: imageWithUrl(quote.card_image),
  feed_thumbnail: imageWithUrl(quote.feed_thumbnail),
  social_cards: (quote.social_cards || []).map(({ key, ...card }) => ({
    ...card,
    url: key && CDN_BASE_URL ? `${CDN_BASE_URL.replace(/\/+$/, '')}/${key}` : null,
  })),
})

const serializeSpeakerProfile = (speaker) => {
  if (!speaker) return null
  const photos = speaker.photos.map(({ storageKey, ...photo }) => ({
    ...photo,
    url: storageKey && CDN_BASE_URL ? `${CDN_BASE_URL.replace(/\/+$/, '')}/${storageKey}` : null,
  }))
  return { slug: speaker.slug, name: speaker.name, nameBn: speaker.nameBn, role: speaker.role, photos }
}

export const getPublicSpeakerProfile = async (slug) => serializeSpeakerProfile(await getPublicSpeakerProfileRow(slug))

export const getQuoteFeed = async ({ category = null, tag = null, speaker = null, q = null, limit = 12, page = 1 }) => {
  const [result, speakerProfile] = await Promise.all([
    listPublishedQuotes({ category, tag, speaker, q, limit, offset: (page - 1) * limit }),
    speaker ? getPublicSpeakerProfile(speaker) : null,
  ])
  const totalPages = Math.ceil(result.total / limit)
  return {
    quotes: result.quotes.map(serializeQuote),
    speakerProfile,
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

export const getQuoteDetailById = async (id) => {
  const quote = await getPublicQuoteByIdRow(id)
  return quote ? serializeQuote(quote) : null
}

export const getRelatedQuotePosts = async (id) => (await listRelatedQuotes(id, 16)).map(serializeQuote)
