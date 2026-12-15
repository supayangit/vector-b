// HLS access guard (Phase 3 — Milestone 4, Part 2).
//
// Mounted at '/uploads/hls' BEFORE express.static: premium videos' streams
// (.m3u8 playlists + .ts segments) are only served with a valid signed HLS
// token matching the REQUESTED video (issued by GET /api/videos/:id/token
// after the auth + tier check). Free-tier videos and every non-HLS asset
// (posters live under /uploads/posters) pass straight through to static.
//
// Performance: each .ts segment is a separate request, so the premium lookup
// is cached in memory for 60s — a premium stream costs one DB read per
// minute per video, everything else hits the cache.

import { getVideoById } from '../repositories/videoRepository.js'
import { isValidId } from '../utils/id.js'
import { isHlsTokenConfigured, verifyHlsToken } from '../services/billing/tokenService.js'

const ACCESS_CACHE_TTL_MS = 60 * 1000
const accessCache = new Map() // videoId -> { isPremium, at }

const getVideoAccess = async (videoId) => {
  const cached = accessCache.get(videoId)
  if (cached && Date.now() - cached.at < ACCESS_CACHE_TTL_MS) return cached

  let isPremium = false
  try {
    const doc = await getVideoById(videoId.toLowerCase())
    isPremium = Boolean(doc?.isPremium)
  } catch (error) {
    // Lookup failure = deny for the premium check below (fail closed), but
    // the cache entry keeps the failure from hammering the DB.
    console.error(`[HLS-GUARD] video lookup failed id=${videoId}: ${error?.message}`)
    isPremium = false
  }

  const entry = { isPremium, at: Date.now() }
  accessCache.set(videoId, entry)
  return entry
}

/** Test/diagnostic hook: drops cached premium lookups. */
export const clearHlsAccessCache = () => accessCache.clear()

/**
 * @param {import('express').Request} req  (mounted at /uploads/hls)
 * @param {import('express').Response} res
 */
export const hlsAccessGuard = async (req, res, next) => {
  try {
    // req.path is relative to the mount: /<videoId>/<file>
    const videoId = req.path.split('/')[1]
    if (!videoId || !isValidId(videoId.toLowerCase())) return next()

    const { isPremium } = await getVideoAccess(videoId)
    if (!isPremium) return next()

    // Premium stream — fail closed if token signing isn't configured.
    if (!isHlsTokenConfigured()) {
      console.error('[HLS-GUARD] premium stream requested but HLS_SECRET is not configured — denying.')
      return res.status(503).json({
        success: false,
        message: 'Premium streaming is not configured on this server.',
      })
    }

    const token = typeof req.query.token === 'string' ? req.query.token : null
    const payload = verifyHlsToken(token)
    if (!payload || payload.videoId !== videoId) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: a valid premium access token is required for this video.',
      })
    }

    return next()
  } catch (error) {
    // Any unexpected failure denies the stream — fail closed.
    console.error(`[HLS-GUARD] guard error: ${error?.message}`)
    return res.status(403).json({
      success: false,
      message: 'Forbidden: could not verify stream access.',
    })
  }
}

export default hlsAccessGuard
