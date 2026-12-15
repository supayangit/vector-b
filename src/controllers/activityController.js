import { getActivities } from '../services/activityService.js'

const sendError = (res, error, message) =>
  res.status(500).json({
    success: false,
    message: error.message || message,
  })

export const fetchActivities = async (req, res) => {
  try {
    const { type = 'all', page = 1, limit = 20 } = req.query

    // Validate type parameter
    if (!['all', 'user', 'admin'].includes(type)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid type parameter. Must be "all", "user", or "admin".',
      })
    }

    const result = await getActivities({
      type,
      page,
      limit,
    })

    return res.status(200).json({
      success: true,
      data: result.activities,
      pagination: result.pagination,
    })
  } catch (error) {
    return sendError(res, error, 'Failed to fetch activities')
  }
}
