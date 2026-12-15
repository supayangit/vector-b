import {
  getAppearanceSettings,
  isValidAppearanceSettings,
  saveAppearanceSettings,
} from '../../services/appearanceSettings.service.js'

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export const getAdminAppearance = async (_req, res) => {
  try {
    const data = await getAppearanceSettings()
    return res.status(200).json({ success: true, data })
  } catch (error) {
    console.error('Failed to fetch admin appearance settings:', error)
    return res.status(500).json({ success: false, message: 'Failed to fetch appearance settings' })
  }
}

export const updateAdminAppearance = async (req, res) => {
  const body = req.body
  const allowedKeys = new Set(['colorGroup', 'surfaceMode'])
  if (!isPlainObject(body) || Object.keys(body).some((key) => !allowedKeys.has(key))) {
    return res.status(400).json({ success: false, message: 'Provide only colorGroup and surfaceMode.' })
  }

  if (!isValidAppearanceSettings(body)) {
    return res.status(400).json({
      success: false,
      message: 'A supported colorGroup and surfaceMode are required.',
    })
  }

  try {
    const data = await saveAppearanceSettings({
      colorGroup: body.colorGroup,
      surfaceMode: body.surfaceMode,
      updatedBy: req.user?.id,
    })
    return res.status(200).json({ success: true, data, message: 'Appearance settings saved.' })
  } catch (error) {
    console.error('Failed to save admin appearance settings:', error)
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode === 400 ? error.message : 'Failed to save appearance settings',
    })
  }
}
