// HLS access-token service (Phase 3 â€” Milestone 4, Part 2).
//
// Short-lived HS256 JWTs gate premium video streams. The player fetches a
// token from GET /api/videos/:id/token (auth + tier check) and appends it as
// ?token= to every HLS request; the stream guard middleware
// (middlewares/hlsAccessGuard.js) verifies the signature, expiry and that the
// token was issued for the REQUESTED video before letting express.static
// serve the .m3u8/.ts bytes.
//
// TTL is deliberately short (6h default): a leaked URL stops working long
// before a subscription could be shared meaningfully, while the player keeps
// a full watch session (and page reloads) covered without re-fetching.

import jwt from 'jsonwebtoken'

const DEFAULT_TTL = '6h'

export const isHlsTokenConfigured = () => Boolean(process.env.HLS_SECRET)

const getSecret = () => {
  const secret = process.env.HLS_SECRET
  if (!secret) {
    throw Object.assign(
      new Error('HLS streaming is not configured on this server (HLS_SECRET missing).'),
      { statusCode: 503 }
    )
  }
  return secret
}

/**
 * Signs a short-lived HLS access token bound to one user + one video.
 *
 * @param {string} userId  internal 24-character user id
 * @param {string} videoId  video the token grants access to
 * @param {string|number} [expiresIn]  token TTL (default 6h)
 * @returns {{ token: string, expiresIn: string, expiresInSeconds: number }}
 */
export const generateHlsToken = (userId, videoId, expiresIn = process.env.HLS_TOKEN_TTL || DEFAULT_TTL) => {
  if (!userId || !videoId) {
    throw Object.assign(new Error('userId and videoId are required to issue an HLS token.'), {
      statusCode: 400,
    })
  }
  const secret = getSecret()
  const token = jwt.sign({ sub: String(userId), videoId: String(videoId) }, secret, {
    expiresIn,
    issuer: 'VECTOR',
  })
  return { token, expiresIn, expiresInSeconds: parseExpiresInSeconds(expiresIn) }
}

/**
 * Verifies an HLS token (signature + expiry). Returns the decoded payload
 * ({ sub, videoId, iat, exp }) or null for ANY failure â€” callers treat null
 * as "deny".
 *
 * @param {string} token
 * @returns {object|null}
 */
export const verifyHlsToken = (token) => {
  if (!token || typeof token !== 'string') return null
  try {
    const payload = jwt.verify(token, getSecret(), { issuer: 'VECTOR' })
    if (!payload?.sub || !payload?.videoId) return null
    return payload
  } catch {
    // expired, tampered, wrong secret, malformed â€” all deny
    return null
  }
}

const parseExpiresInSeconds = (expiresIn) => {
  if (typeof expiresIn === 'number') return expiresIn
  const match = /^(\d+)\s*(s|m|h|d)$/.exec(String(expiresIn).trim())
  if (!match) return 6 * 60 * 60
  const value = Number(match[1])
  const unitSeconds = { s: 1, m: 60, h: 3600, d: 86400 }[match[2]]
  return value * unitSeconds
}

