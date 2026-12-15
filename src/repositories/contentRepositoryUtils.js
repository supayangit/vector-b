import { getPool } from '../config/pg.js'
import { withDatabaseErrorMapping } from '../db/errors.js'

export const db = (executor) => executor || getPool()
export const mapDbError = withDatabaseErrorMapping
export const idString = (value, field = 'id') => {
  if (value === null || value === undefined || String(value).trim() === '') {
    throw Object.assign(new Error(`${field} is required`), { statusCode: 400, name: 'ValidationError' })
  }
  return String(value).trim()
}
export const requiredText = (value, field, { trim = true, max = Infinity } = {}) => {
  if (typeof value !== 'string') throw Object.assign(new Error(`${field} must be a string`), { statusCode: 400, name: 'ValidationError' })
  const result = trim ? value.trim() : value
  if (!result) throw Object.assign(new Error(`${field} is required`), { statusCode: 400, name: 'ValidationError' })
  if (result.length > max) throw Object.assign(new Error(`${field} must be at most ${max} characters`), { statusCode: 400, name: 'ValidationError' })
  return result
}
export const nonNegativeNumber = (value, field, fallback = 0) => {
  const result = value == null ? fallback : Number(value)
  if (!Number.isFinite(result) || result < 0) throw Object.assign(new Error(`${field} must be a non-negative number`), { statusCode: 400, name: 'ValidationError' })
  return result
}
export const integer = (value, field, fallback = 0, min = 0) => {
  const result = value == null ? fallback : Number(value)
  if (!Number.isInteger(result) || result < min) throw Object.assign(new Error(`${field} must be an integer greater than or equal to ${min}`), { statusCode: 400, name: 'ValidationError' })
  return result
}
export const serializeRow = (row, { omit = [], aliases = {} } = {}) => {
  if (!row) return null
  const result = {}
  for (const [key, value] of Object.entries(row)) {
    if (omit.includes(key)) continue
    const target = aliases[key] || key.replace(/_([a-z])/g, (_, char) => char.toUpperCase())
    result[target] = value
  }
  if (result.id !== undefined && result._id === undefined) {
    result._id = String(result.id)
    delete result.id
  }
  return result
}
export const pageOptions = ({ page = 1, limit = 20, skip } = {}, maxLimit = 100) => {
  const safeLimit = Math.max(1, Math.min(maxLimit, Number.parseInt(limit, 10) || 20))
  const safeSkip = skip == null
    ? (Math.max(1, Number.parseInt(page, 10) || 1) - 1) * safeLimit
    : Math.max(0, Number.parseInt(skip, 10) || 0)
  return { limit: safeLimit, skip: safeSkip, page: Math.floor(safeSkip / safeLimit) + 1 }
}
export const setAssignments = (patch, allowed, startAt = 2) => {
  const entries = Object.entries(patch || {}).filter(([key, value]) => allowed[key] && value !== undefined)
  return {
    entries,
    sql: entries.map(([key], index) => `${allowed[key]} = $${startAt + index}`).join(', '),
    values: entries.map(([, value]) => value),
  }
}
