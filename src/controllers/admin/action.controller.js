import {
  deleteAdminReport,
  listAdminReports,
  updateAdminReport,
} from '../../services/admin/action.service.js'

const getAdminId = (req) => req.user?.id || req.user?._id || req.session?.user?.id

export const getAdminActions = async (req, res) => {
  const type = String(req.query.type || '').trim().toLowerCase()

  if (type !== 'report') {
    return res.status(400).json({ success: false, message: 'Unknown admin action type' })
  }

  try {
    const result = await listAdminReports({
      filter: req.query.filter ?? req.query.status,
      page: req.query.page,
      limit: req.query.limit,
      contentType: req.query.contentType,
    })

    return res.status(200).json({
      success: true,
      data: result.reports,
      filter: result.filter,
      pagination: result.pagination,
      contentType: result.contentType,
    })
  } catch (error) {
    if (error.message === 'InvalidReportStatusFilter') {
      return res.status(400).json({
        success: false,
        message: 'Invalid report status filter. Use pending, reviewed, dismissed, or all.',
      })
    }
    if (error.message === 'InvalidReportContentType') return res.status(400).json({ success: false, message: 'Invalid contentType. Use video, news, or all.' })

    return res.status(500).json({ success: false, message: error.message || 'Failed to fetch reports' })
  }
}

export const updateAdminAction = async (req, res) => {
  if (String(req.query.type || '').trim().toLowerCase() !== 'report') {
    return res.status(400).json({ success: false, message: 'Unknown admin action type' })
  }

  try {
    const report = await updateAdminReport({
      reportId: req.params.id,
      status: String(req.body.status || '').trim().toLowerCase(),
      adminNote: req.body.adminNote,
      reviewedBy: getAdminId(req),
      contentType: req.query.contentType || 'video',
    })
    return res.status(200).json({ success: true, data: report })
  } catch (error) {
    const statusCode = {
      InvalidReportId: 400,
      InvalidReportStatus: 400,
      InvalidReviewerId: 401,
      InvalidReportContentType: 400,
      ReportNotFound: 404,
    }[error.message] || 500
    return res.status(statusCode).json({ success: false, message: error.message || 'Failed to update report' })
  }
}

export const deleteAdminAction = async (req, res) => {
  if (String(req.query.type || '').trim().toLowerCase() !== 'report') {
    return res.status(400).json({ success: false, message: 'Unknown admin action type' })
  }

  try {
    const result = await deleteAdminReport(req.params.id, req.query.contentType || 'video')
    return res.status(200).json({ success: true, data: result })
  } catch (error) {
    const statusCode = {
      InvalidReportId: 400,
      ReportNotFound: 404,
      PendingReportCannotBeDeleted: 409,
      InvalidReportContentType: 400,
    }[error.message] || 500
    return res.status(statusCode).json({ success: false, message: error.message || 'Failed to delete report' })
  }
}

export default { getAdminActions, updateAdminAction, deleteAdminAction }
