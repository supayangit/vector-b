import { findReport, createReport as createPgReport } from '../repositories/reportRepository.js'
import { REPORT_REASON_SET } from '../config/reportReasons.js'
import { isValidId } from '../utils/id.js'

export const createReport = async ({ userId, videoId, reason, description }) => {
  if (!userId || !videoId || !isValidId(userId) || !isValidId(videoId)) throw new Error('Invalid userId or videoId')
  const normalizedReason = String(reason || '').trim()
  if (!REPORT_REASON_SET.has(normalizedReason)) throw new Error('InvalidReportReason')
  if (await findReport(userId, videoId)) throw new Error('DuplicateReport')
  return createPgReport({ userId, videoId, reason: normalizedReason, description: String(description || '').trim() })
}
