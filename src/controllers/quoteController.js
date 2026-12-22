import { getLeadQuote, getQuoteDetail, getQuoteDetailById, getQuoteFeed } from '../services/quoteService.js'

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
