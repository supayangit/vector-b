import { getLeadQuote, getQuoteDetail, getQuoteDetailById, getQuoteFeed, getRelatedQuotePosts } from '../services/quoteService.js'
import { getQuoteInteraction, getQuoteLibrary, setQuoteLike, setQuoteSave } from '../services/quoteInteractionService.js'
import { createQuoteGuestId, issueQuoteGuestCookie, readQuoteGuestId } from '../utils/quoteGuestIdentity.js'
import { recordQuoteRead } from '../services/quoteReadService.js'
import { recordQuoteShare } from '../services/quoteShareService.js'
import { getMyNewsReportState, submitNewsReport } from '../services/newsReportService.js'

export const MAX_QUOTE_SEARCH_LENGTH = 100

const positiveInteger = (value, fallback) => {
  const parsed = Number.parseInt(value, 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

export const getQuotes = async (req, res) => {
  try {
    const page = positiveInteger(req.query.page, 1)
    const limit = Math.min(50, positiveInteger(req.query.limit, 12))
    const { category, tag, speaker } = req.query
    if (req.query.q !== undefined && typeof req.query.q !== 'string') {
      return res.status(400).json({ success: false, message: 'Search query must be a single text value' })
    }
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''
    if (q.length > MAX_QUOTE_SEARCH_LENGTH) {
      return res.status(400).json({ success: false, message: `Search query must be ${MAX_QUOTE_SEARCH_LENGTH} characters or fewer` })
    }
    const result = await getQuoteFeed({
      page,
      limit,
      category: typeof category === 'string' ? category : null,
      tag: typeof tag === 'string' ? tag : null,
      speaker: typeof speaker === 'string' ? speaker : null,
      q: q || null,
    })

    return res.status(200).json({ success: true, data: result.quotes, pagination: result.pagination, speakerProfile: result.speakerProfile })
  } catch {
    return res.status(500).json({ success: false, message: 'Server error while fetching quotes' })
  }
}

export const getLead = async (_req, res) => {
  try {
    const quote = await getLeadQuote()
    if (!quote) return res.status(404).json({ success: false, message: 'No published quote is available' })
    return res.status(200).json({ success: true, data: quote })
  } catch {
    return res.status(500).json({ success: false, message: 'Server error while fetching lead quote' })
  }
}

export const getQuote = async (req, res) => {
  try {
    const quote = await getQuoteDetail(req.params.slug)
    if (!quote) return res.status(404).json({ success: false, message: 'Quote not found' })
    return res.status(200).json({ success: true, data: quote })
  } catch {
    return res.status(500).json({ success: false, message: 'Server error while fetching quote' })
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const getQuoteById = async (req, res) => {
  const id = req.params.id
  if (!UUID_PATTERN.test(id)) return res.status(400).json({ success: false, message: 'Invalid quote ID' })

  try {
    const quote = await getQuoteDetailById(id)
    if (!quote) return res.status(404).json({ success: false, message: 'Quote not found' })
    return res.status(200).json({ success: true, data: quote })
  } catch {
    return res.status(500).json({ success: false, message: 'Server error while fetching quote' })
  }
}

export const getRelatedQuotes = async (req, res) => {
  if (!UUID_PATTERN.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid quote ID' })
  try {
    const data = await getRelatedQuotePosts(req.params.id)
    return res.status(200).json({ success: true, data })
  } catch {
    return res.status(500).json({ success: false, message: 'Server error while fetching related quotes' })
  }
}

const interactionError = (res, error, fallback) => res.status(error?.statusCode || 500)
  .json({ success: false, message: error?.message || fallback })

export const createNewsReport = async (req, res) => {
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'reason')) {
    return res.status(400).json({ success: false, message: 'Request body must contain only reason' })
  }
  try {
    const report = await submitNewsReport({ userId: String(req.user?.id || ''), quoteId: req.params.id, reason: body.reason })
    return res.status(201).json({ success: true, data: report })
  } catch (error) {
    const known = {
      InvalidUserId: [401, 'Unauthorized'],
      InvalidQuoteId: [400, 'Invalid quote ID'],
      InvalidNewsReportReason: [400, 'Invalid news report reason'],
      QuoteNotFound: [404, 'Quote not found'],
      DuplicateNewsReport: [409, 'You have already reported this news post'],
    }
    const [status, message] = known[error.message] || [500, 'Could not submit report']
    return res.status(status).json({ success: false, message })
  }
}

export const getMyNewsReport = async (req, res) => {
  try {
    const hasReported = await getMyNewsReportState({ userId: req.user?.id || null, quoteId: req.params.id })
    return res.status(200).json({ success: true, data: { hasReported } })
  } catch (error) {
    if (error.message === 'InvalidQuoteId') return res.status(400).json({ success: false, message: 'Invalid quote ID' })
    return res.status(500).json({ success: false, message: 'Could not load report state' })
  }
}

export const getQuoteInteractions = async (req, res) => {
  try {
    let anonymousId = req.user ? null : readQuoteGuestId(req)
    if (!req.user && !anonymousId) anonymousId = createQuoteGuestId()
    const data = await getQuoteInteraction({ quoteId: req.params.id, userId: req.user?.id || null, anonymousId })
    if (!req.user && !readQuoteGuestId(req)) issueQuoteGuestCookie(res, anonymousId)
    return res.json({ success: true, data })
  } catch (error) { return interactionError(res, error, 'Could not load quote interactions') }
}

export const setQuoteLikeState = async (req, res) => {
  try {
    const userId = req.user?.id ? String(req.user.id) : null
    const anonymousId = req.quoteGuestId || readQuoteGuestId(req)
    const data = await setQuoteLike({ quoteId: req.params.id, userId, anonymousId, liked: req.body?.liked })
    return res.json({ success: true, data })
  } catch (error) { return interactionError(res, error, 'Could not update quote like') }
}

export const setQuoteSaveState = async (req, res) => {
  try {
    const data = await setQuoteSave({
      quoteId: req.params.id,
      userId: String(req.user?.id || ''),
      anonymousId: readQuoteGuestId(req),
      saved: req.body?.saved,
    })
    return res.json({ success: true, data })
  } catch (error) { return interactionError(res, error, 'Could not update quote save') }
}

export const getQuoteLibraryItems = async (req, res) => {
  try {
    const page = positiveInteger(req.query.page, 1)
    const limit = Math.min(50, positiveInteger(req.query.limit, 12))
    const result = await getQuoteLibrary({ userId: String(req.user?.id || ''), type: req.query.type || 'liked', page, limit })
    return res.json(result)
  } catch (error) { return interactionError(res, error, 'Could not load quote library') }
}

export const recordQuoteReadEvent = async (req, res) => {
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => key !== 'eventId')) {
    return res.status(400).json({ success: false, message: 'Request body must contain only eventId' })
  }
  try {
    const data = await recordQuoteRead({ quoteId: req.params.id, eventId: body.eventId })
    return res.status(200).json({ success: true, data })
  } catch (error) { return interactionError(res, error, 'Could not record quote read') }
}

export const recordQuoteShareEvent = async (req, res) => {
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).sort().join(',') !== 'eventId,platform') {
    return res.status(400).json({ success: false, message: 'Request body must contain eventId and platform' })
  }
  try {
    const userId = req.user?.id ? String(req.user.id) : ''
    const guestId = req.quoteGuestId || readQuoteGuestId(req)
    const actorId = userId ? `user:${userId}` : guestId ? `guest:${guestId}` : ''
    const data = await recordQuoteShare({ quoteId: req.params.id, eventId: body.eventId, platform: body.platform, actorId })
    return res.status(200).json({ success: true, data })
  } catch (error) { return interactionError(res, error, 'Could not record quote share') }
}
