import { getReportById, listAdminReports as listPgReports, updateReportReview, deleteReport } from '../../repositories/reportRepository.js'
import { deleteNewsReport, getNewsReportById, listAdminAllReports, listAdminNewsReports, updateNewsReportReview } from '../../repositories/newsReportRepository.js'
import { getPaginationMetadata, getPaginationParams } from '../../utils/pagination.js'
import { isValidId } from '../../utils/id.js'

const REPORT_STATUSES = new Set(['pending', 'reviewed', 'dismissed'])
const normalizeFilter = (filter) => {
  if (!filter || String(filter).trim().toLowerCase() === 'active') return { activeOnly: true, statuses: undefined }
  const statuses = String(filter).split(',').map((value) => value.trim().toLowerCase()).filter(Boolean)
  if (statuses.includes('all')) return { activeOnly: false, statuses: undefined }
  const invalid = statuses.find((status) => !REPORT_STATUSES.has(status))
  if (invalid) throw new Error('InvalidReportStatusFilter')
  return { activeOnly: false, statuses }
}
const asReportResponseShape = (report) => {
  if (!report) return null
  const { video, user, reviewer, ...rest } = report
  return { ...rest, videoId: video || report.videoId, userId: user || report.userId, reviewedBy: reviewer || report.reviewedBy }
}

export const listAdminReports = async ({ filter, page = 1, limit = 20, contentType = 'video' } = {}) => {
  const { page: safePage, limit: safeLimit } = getPaginationParams({ page, limit })
  const query = normalizeFilter(filter)
  const type = String(contentType || 'video').trim().toLowerCase()
  if (!['video', 'news', 'all'].includes(type)) throw new Error('InvalidReportContentType')
  const result = type === 'news'
    ? await listAdminNewsReports({ ...query, page: safePage, limit: safeLimit })
    : type === 'all'
      ? await listAdminAllReports({ ...query, page: safePage, limit: safeLimit })
      : await listPgReports({ ...query, page: safePage, limit: safeLimit })
  if (type === 'all') return { reports: result.reports, filter: filter || 'active', contentType: type, pagination: getPaginationMetadata(safePage, safeLimit, result.total) }
  const reports = type === 'news'
    ? result.reports.map((report) => ({ ...asReportResponseShape(report), contentType: 'news', quoteId: report.quote || report.quoteId }))
    : result.reports.map(asReportResponseShape)
  return { reports, filter: filter || 'active', contentType: type, pagination: getPaginationMetadata(safePage, safeLimit, result.total) }
}

export const updateAdminReport = async ({ reportId, status, adminNote = '', reviewedBy, contentType = 'video' }) => {
  if (!isValidId(reportId)) throw new Error('InvalidReportId')
  if (!['reviewed', 'dismissed'].includes(status)) throw new Error('InvalidReportStatus')
  if (!reviewedBy || !isValidId(reviewedBy)) throw new Error('InvalidReviewerId')
  const type = String(contentType || 'video').trim().toLowerCase()
  if (!['video', 'news'].includes(type)) throw new Error('InvalidReportContentType')
  const report = type === 'news'
    ? await updateNewsReportReview({ reportId, status, adminNote: String(adminNote || '').trim(), reviewedBy })
    : await updateReportReview({ reportId, status, adminNote: String(adminNote || '').trim(), reviewedBy })
  if (!report) throw new Error('ReportNotFound')
  return type === 'news'
    ? { ...asReportResponseShape(report), contentType: 'news', quoteId: report.quote || report.quoteId }
    : asReportResponseShape(report)
}

export const deleteAdminReport = async (reportId, contentType = 'video') => {
  if (!isValidId(reportId)) throw new Error('InvalidReportId')
  const type = String(contentType || 'video').trim().toLowerCase()
  if (!['video', 'news'].includes(type)) throw new Error('InvalidReportContentType')
  const report = type === 'news' ? await getNewsReportById(reportId) : await getReportById(reportId)
  if (!report) throw new Error('ReportNotFound')
  if (!['reviewed', 'dismissed'].includes(report.status)) throw new Error('PendingReportCannotBeDeleted')
  if (type === 'news') await deleteNewsReport(reportId)
  else await deleteReport(reportId)
  return { id: reportId }
}

export default { listAdminReports, updateAdminReport, deleteAdminReport }
