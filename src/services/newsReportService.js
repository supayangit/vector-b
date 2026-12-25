import { NEWS_REPORT_REASON_SET } from '../config/newsReportReasons.js'
import { createNewsReport, hasNewsReport } from '../repositories/newsReportRepository.js'
import { isValidId } from '../utils/id.js'

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export const submitNewsReport = async ({ userId, quoteId, reason } = {}) => {
  if (!userId || !isValidId(userId)) throw Object.assign(new Error('InvalidUserId'), { statusCode: 401 })
  if (typeof quoteId !== 'string' || !uuidPattern.test(quoteId)) throw Object.assign(new Error('InvalidQuoteId'), { statusCode: 400 })
  if (typeof reason !== 'string' || !NEWS_REPORT_REASON_SET.has(reason)) throw Object.assign(new Error('InvalidNewsReportReason'), { statusCode: 400 })
  try {
    const report = await createNewsReport({ userId, quoteId, reason })
    if (!report) throw Object.assign(new Error('QuoteNotFound'), { statusCode: 404 })
    return report
  } catch (error) {
    if (error.code === 11000 || error.code === '23505' || error.name === 'Conflict') {
      throw Object.assign(new Error('DuplicateNewsReport'), { statusCode: 409 })
    }
    throw error
  }
}

export const getMyNewsReportState = async ({ userId, quoteId } = {}) => {
  if (typeof quoteId !== 'string' || !uuidPattern.test(quoteId)) throw Object.assign(new Error('InvalidQuoteId'), { statusCode: 400 })
  if (!userId || !isValidId(userId)) return false
  return hasNewsReport(userId, quoteId)
}
