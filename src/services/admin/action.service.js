import { getReportById, listAdminReports as listPgReports, updateReportReview, deleteReport } from '../../repositories/reportRepository.js'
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

export const listAdminReports = async ({ filter, page = 1, limit = 20 } = {}) => {
  const { page: safePage, limit: safeLimit } = getPaginationParams({ page, limit })
  const query = normalizeFilter(filter)
  const result = await listPgReports({ ...query, page: safePage, limit: safeLimit })
  return { reports: result.reports.map(asReportResponseShape), filter: filter || 'active', pagination: getPaginationMetadata(safePage, safeLimit, result.total) }
}

export const updateAdminReport = async ({ reportId, status, adminNote = '', reviewedBy }) => {
  if (!isValidId(reportId)) throw new Error('InvalidReportId')
  if (!['reviewed', 'dismissed'].includes(status)) throw new Error('InvalidReportStatus')
  if (!reviewedBy || !isValidId(reviewedBy)) throw new Error('InvalidReviewerId')
  const report = await updateReportReview({ reportId, status, adminNote: String(adminNote || '').trim(), reviewedBy })
  if (!report) throw new Error('ReportNotFound')
  return asReportResponseShape(report)
}

export const deleteAdminReport = async (reportId) => {
  if (!isValidId(reportId)) throw new Error('InvalidReportId')
  const report = await getReportById(reportId)
  if (!report) throw new Error('ReportNotFound')
  if (!['reviewed', 'dismissed'].includes(report.status)) throw new Error('PendingReportCannotBeDeleted')
  await deleteReport(reportId)
  return { id: reportId }
}

export default { listAdminReports, updateAdminReport, deleteAdminReport }
