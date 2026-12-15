import { APPEARANCE_COLOR_GROUPS, APPEARANCE_SURFACE_MODES, DEFAULT_APPEARANCE_SETTINGS, findAppearanceSettings, upsertAppearanceSettings } from '../repositories/appearanceSettingsRepository.js'

export { DEFAULT_APPEARANCE_SETTINGS }

export const isValidAppearanceSettings = ({ colorGroup, surfaceMode } = {}) => (
  APPEARANCE_COLOR_GROUPS.includes(colorGroup)
  && APPEARANCE_SURFACE_MODES.includes(surfaceMode)
)

const toPublicSettings = (settings) => ({
  colorGroup: settings.colorGroup,
  surfaceMode: settings.surfaceMode,
  updatedAt: settings.updatedAt || null,
})

export const getAppearanceSettings = async () => {
  const settings = await findAppearanceSettings()
  return settings ? toPublicSettings(settings) : { ...DEFAULT_APPEARANCE_SETTINGS, updatedAt: null }
}

export const saveAppearanceSettings = async ({ colorGroup, surfaceMode, updatedBy }) => {
  if (!isValidAppearanceSettings({ colorGroup, surfaceMode })) {
    const error = new Error('Unsupported color group or surface mode')
    error.statusCode = 400
    throw error
  }

  const settings = await upsertAppearanceSettings({ colorGroup, surfaceMode, updatedBy })

  return toPublicSettings(settings)
}
