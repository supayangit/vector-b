import { getPlatformStats } from '../../services/admin/platform.service.js'

const sendError = (res, error, message) => {
  res.status(500).json({
    success: false,
    message: error.message || message,
  })
}

export const getPlatform = async (req, res) => {
  const type = req.query.type
  if (!type) {
    return res.status(400).json({
      success: false,
      message: 'Query parameter type is required',
    })
  }

  if (type !== 'server') {
    return res.status(400).json({
      success: false,
      message: `Unsupported platform type: ${type}`,
    })
  }

  try {
    const data = await getPlatformStats({ type })
    return res.status(200).json({ success: true, data })
  } catch (error) {
    return sendError(res, error, 'Server error while fetching platform statistics')
  }
}
