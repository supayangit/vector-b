import { recordPublishedQuoteShare } from '../repositories/quoteShareRepository.js'

export const QUOTE_SHARE_PLATFORMS = new Set(['facebook', 'telegram', 'whatsapp', 'copy_link'])
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const invalid = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode })

export const recordQuoteShare = async ({ quoteId, eventId, platform }) => {
  if (typeof quoteId !== 'string' || !uuidPattern.test(quoteId)) throw invalid('Invalid quote ID')
  if (typeof eventId !== 'string' || !uuidPattern.test(eventId)) throw invalid('eventId must be a UUID')
  if (typeof platform !== 'string' || !QUOTE_SHARE_PLATFORMS.has(platform)) throw invalid('Unsupported share platform')

  const result = await recordPublishedQuoteShare({ quoteId, eventId, platform })
  if (!result) throw invalid('Published quote not found', 404)
  if (result.conflict) throw invalid('Share event does not match this quote and platform', 409)
  return { quoteId, shareCount: result.shareCount, counted: result.counted }
}
