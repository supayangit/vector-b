import { createHash } from 'node:crypto'
import { recordPublishedQuoteShare } from '../repositories/quoteShareRepository.js'

export const QUOTE_SHARE_PLATFORMS = new Set(['facebook', 'telegram', 'whatsapp', 'copy_link'])
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const invalid = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode })

export const createQuoteShareEventId = ({ quoteId, actorId }) => {
  const bytes = createHash('sha256').update(`quote-share:${quoteId}:${actorId}`).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export const recordQuoteShare = async ({ quoteId, eventId, platform, actorId }) => {
  if (typeof quoteId !== 'string' || !uuidPattern.test(quoteId)) throw invalid('Invalid quote ID')
  if (typeof eventId !== 'string' || !uuidPattern.test(eventId)) throw invalid('eventId must be a UUID')
  if (typeof platform !== 'string' || !QUOTE_SHARE_PLATFORMS.has(platform)) throw invalid('Unsupported share platform')
  if (typeof actorId !== 'string' || !actorId.trim()) throw invalid('Share viewer identity is required', 503)

  const stableEventId = createQuoteShareEventId({ quoteId, actorId: actorId.trim() })
  const result = await recordPublishedQuoteShare({ quoteId, eventId: stableEventId, platform })
  if (!result) throw invalid('Published quote not found', 404)
  if (result.conflict) throw invalid('Share event does not match this quote and platform', 409)
  return { quoteId, shareCount: result.shareCount, counted: result.counted }
}
