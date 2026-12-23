import { recordPublishedQuoteRead } from '../repositories/quoteReadRepository.js'

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const invalid = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode })

export const recordQuoteRead = async ({ quoteId, eventId }) => {
  if (typeof quoteId !== 'string' || !uuidPattern.test(quoteId)) throw invalid('Invalid quote ID')
  if (typeof eventId !== 'string' || !uuidPattern.test(eventId)) throw invalid('eventId must be a UUID')
  const result = await recordPublishedQuoteRead({ quoteId, eventId })
  if (!result) throw invalid('Published quote not found', 404)
  if (result.conflict) throw invalid('Read event does not match this quote', 409)
  return { quoteId, readCount: result.readCount, counted: result.counted }
}
