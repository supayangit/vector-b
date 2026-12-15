import { setVideoSaveState } from '../services/saveService.js'
import { createReport } from '../services/reportService.js'

const normalizeUserId = (req) => {
  if (req.user && (req.user.id || req.user._id)) return String(req.user.id || req.user._id)
  return null
}

export const performAction = async (req, res) => {
  try {
    const userId = normalizeUserId(req)
    const type = String(req.query.type || '').toLowerCase()
    const { videoId, reason, description, saved } = req.body

    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized: missing user context' })
    }

    if (!videoId) {
      return res.status(400).json({ success: false, message: 'videoId is required' })
    }

    if (type === 'save') {
      const result = await setVideoSaveState({ userId, videoId, saved: Boolean(saved) })
      return res.status(200).json({ success: true, data: result })
    }

    if (type === 'report') {
      try {
        const report = await createReport({ userId, videoId, reason, description })
        return res.status(201).json({ success: true, data: report })
      } catch (reportError) {
        if (reportError.message === 'InvalidReportReason') {
          return res.status(400).json({ success: false, message: 'Invalid report reason' })
        }
        if (reportError.message === 'DuplicateReport') {
          return res.status(409).json({ success: false, message: 'You have already reported this video' })
        }
        throw reportError
      }
    }

    return res.status(400).json({ success: false, message: 'Unknown action type' })
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message })
  }
}
