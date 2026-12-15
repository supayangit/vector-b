import { getPool } from '../config/pg.js'
import { withDatabaseErrorMapping } from '../db/errors.js'

export const APPEARANCE_COLOR_GROUPS = ['coral','tomato','red','ocean','violet','pink','purple','blue']
export const APPEARANCE_SURFACE_MODES = ['group','neutral','modern']
export const DEFAULT_APPEARANCE_SETTINGS = Object.freeze({ colorGroup: 'coral', surfaceMode: 'group' })
const cols = `id AS "_id", color_group AS "colorGroup", surface_mode AS "surfaceMode", updated_by AS "updatedBy", created_at AS "createdAt", updated_at AS "updatedAt"`
const serialize = (r) => r && ({ _id: r._id, colorGroup: r.colorGroup, surfaceMode: r.surfaceMode, updatedBy: r.updatedBy, createdAt: r.createdAt, updatedAt: r.updatedAt })
const db = (executor) => executor || getPool()
const validate = ({ colorGroup, surfaceMode }) => {
  if (!APPEARANCE_COLOR_GROUPS.includes(colorGroup) || !APPEARANCE_SURFACE_MODES.includes(surfaceMode)) throw Object.assign(new Error('Unsupported color group or surface mode'), { statusCode: 400 })
}
export const findAppearanceSettings = async (executor) => {
  const { rows } = await db(executor).query(`SELECT ${cols} FROM site_appearance_settings WHERE id='global' LIMIT 1`)
  return serialize(rows[0])
}
export const upsertAppearanceSettings = async ({ colorGroup, surfaceMode, updatedBy = null }, executor) => {
  validate({ colorGroup, surfaceMode })
  return withDatabaseErrorMapping(async () => {
    const { rows } = await db(executor).query(`INSERT INTO site_appearance_settings(id,color_group,surface_mode,updated_by) VALUES ('global',$1,$2,$3) ON CONFLICT(id) DO UPDATE SET color_group=EXCLUDED.color_group,surface_mode=EXCLUDED.surface_mode,updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING ${cols}`,
      [colorGroup,surfaceMode,updatedBy ? String(updatedBy) : null])
    return serialize(rows[0])
  })
}
