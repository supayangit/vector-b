import { listActivities, deleteActivities } from '../../services/admin/activity.service.js'

export const getActivities = async (req, res) => {
  try {
    const type = req.query.type || 'all'
    const page = Number(req.query.page || '1')
    const limit = Number(req.query.limit || '20')
    const search = String(req.query.search || '')
    const month = String(req.query.month || '')

    const result = await listActivities({ type, page, limit, search, month })
    return res.status(200).json({
      success: true,
      data: {
        users: result.users,
        admins: result.admins,
      },
      pagination: result.pagination,
    })
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || 'Failed to fetch activities' })
  }
}

export const removeActivities = async (req, res) => {
  try {
    const ids = req.body?.ids || []
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, message: 'ids array required' })
    }

    const result = await deleteActivities(ids)
    return res.status(200).json({ success: true, deletedCount: result.deletedCount })
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || 'Failed to delete activities' })
  }
}

export default { getActivities, removeActivities }
