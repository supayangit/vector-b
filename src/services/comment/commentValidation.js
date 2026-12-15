import { isValidId } from '../../utils/id.js'

export const isValidCommentId = (value) => isValidId(String(value || ''))

export const serviceError = (message, status = 400) => {
  const error = new Error(message)
  error.status = status
  return error
}

const MAX_COMMENT_LENGTH = 2000

export const normalizeText = (text) => {
  const value = String(text ?? '').trim()
  if (!value) throw serviceError('Comment text is required')
  if (value.length > MAX_COMMENT_LENGTH) throw serviceError(`Comment text cannot exceed ${MAX_COMMENT_LENGTH} characters`)
  return value
}

export const normalizeId = (value, name) => {
  if (!isValidCommentId(value)) throw serviceError(`Invalid ${name}`)
  return String(value)
}

export default { isValidCommentId, serviceError, normalizeText, normalizeId }
