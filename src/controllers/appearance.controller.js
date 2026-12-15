import { getAppearanceSettings } from '../services/appearanceSettings.service.js'

export const getActiveAppearance = async (_req, res) => {
  try {
    const data = await getAppearanceSettings()
    return res.status(200).json({ success: true, data })
  } catch (error) {
    console.error('Failed to fetch active appearance settings:', error)
    return res.status(500).json({ success: false, message: 'Failed to fetch appearance settings' })
  }
}
