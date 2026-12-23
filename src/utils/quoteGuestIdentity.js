import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { BETTER_AUTH_SECRET, IS_PRODUCTION } from '../config/env.js'

export const QUOTE_GUEST_COOKIE = 'vector_quote_guest'
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const signatureFor = (id) => createHmac('sha256', BETTER_AUTH_SECRET).update(`quote-guest:${id}`).digest('base64url')

export const readQuoteGuestId = (req) => {
  const value = req.cookies?.[QUOTE_GUEST_COOKIE]
  if (typeof value !== 'string') return null
  const separator = value.lastIndexOf('.')
  if (separator < 0) return null
  const id = value.slice(0, separator)
  const signature = value.slice(separator + 1)
  if (!uuidPattern.test(id) || !signature || !BETTER_AUTH_SECRET) return null
  const expected = Buffer.from(signatureFor(id))
  const supplied = Buffer.from(signature)
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null
  return id
}

export const issueQuoteGuestCookie = (res, id = randomUUID()) => {
  if (!BETTER_AUTH_SECRET) throw Object.assign(new Error('Anonymous likes are temporarily unavailable'), { statusCode: 503 })
  res.cookie(QUOTE_GUEST_COOKIE, `${id}.${signatureFor(id)}`, {
    httpOnly: true,
    secure: IS_PRODUCTION,
    sameSite: IS_PRODUCTION ? 'none' : 'lax',
    path: '/',
    maxAge: 365 * 24 * 60 * 60 * 1000,
  })
  return id
}

export const createQuoteGuestId = () => randomUUID()
