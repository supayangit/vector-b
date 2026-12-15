import { normalizeId, serviceError } from './commentValidation.js'

export const parseCursor = (cursor) => {
  if (!cursor) return null
  try {
    const decoded = Buffer.from(cursor, 'base64').toString('utf8')
    const [createdAt, id] = decoded.split('|')
    return { createdAt: new Date(createdAt), id: normalizeId(id, 'cursorId') }
  } catch (error) {
    throw serviceError('Invalid pagination cursor', 400)
  }
}

export const buildCursor = (comment) => {
  return Buffer.from(`${comment.createdAt.toISOString()}|${comment._id}`).toString('base64')
}

export default { parseCursor, buildCursor }
