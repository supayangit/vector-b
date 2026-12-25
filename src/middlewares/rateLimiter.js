import rateLimit from "express-rate-limit";
import { createHash } from 'node:crypto'
import { createRedis } from '../config/redis.js'
import { createQuoteGuestId, issueQuoteGuestCookie, readQuoteGuestId } from '../utils/quoteGuestIdentity.js'

let interactionRedis
const getInteractionRedis = () => {
  if (!interactionRedis) interactionRedis = createRedis({ maxRetriesPerRequest: 1, connectTimeout: 1000, commandTimeout: 1500 })
  return interactionRedis
}

const positiveLimit = (name, fallback) => {
  const value = Number.parseInt(process.env[name], 10)
  return Number.isInteger(value) && value > 0 ? value : fallback
}

const minute = 60_000
export const QUOTE_INTERACTION_LIMITS = Object.freeze({
  like: Object.freeze({ windowMs: minute, identity: positiveLimit('QUOTE_LIKE_IDENTITY_LIMIT', 60), ip: positiveLimit('QUOTE_LIKE_IP_LIMIT', 180), failClosed: true }),
  read: Object.freeze({ windowMs: minute, identity: positiveLimit('QUOTE_READ_IDENTITY_LIMIT', 60), ip: positiveLimit('QUOTE_READ_IP_LIMIT', 180), failClosed: false }),
  share: Object.freeze({ windowMs: minute, identity: positiveLimit('QUOTE_SHARE_IDENTITY_LIMIT', 60), ip: positiveLimit('QUOTE_SHARE_IP_LIMIT', 180), failClosed: false }),
})

// Runs after optionalAuth and establishes a validated identity for both layers.
// Anonymous IDs are only accepted from the signed, HttpOnly guest cookie.
export const prepareQuoteInteractionIdentity = (req, res, next) => {
  if (req.user?.id) {
    req.quoteRateIdentity = { type: 'user', value: String(req.user.id) }
    return next()
  }
  let anonymousId = readQuoteGuestId(req)
  if (!anonymousId) {
    anonymousId = createQuoteGuestId()
    try {
      issueQuoteGuestCookie(res, anonymousId)
    } catch {
      return res.status(503).json({ success: false, message: 'Interaction service is temporarily unavailable' })
    }
  }
  req.quoteGuestId = anonymousId
  req.quoteRateIdentity = { type: 'guest', value: anonymousId }
  return next()
}

const hashKeyPart = (value) => createHash('sha256').update(String(value)).digest('hex')
const incrementScript = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if count == 1 or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`

export const createQuoteInteractionLimiter = ({ action, limits = QUOTE_INTERACTION_LIMITS[action], redis = getInteractionRedis, logger = console } = {}) => {
  if (!limits) throw new Error(`Unknown quote interaction limiter: ${action}`)
  return async (req, res, next) => {
    const identity = req.quoteRateIdentity
    if (!identity?.value || !req.ip) return res.status(503).json({ success: false, message: 'Interaction service is temporarily unavailable' })
    const counters = [
      { layer: 'identity', type: identity.type, value: identity.value, max: limits.identity },
      { layer: 'ip', type: 'ip', value: req.ip, max: limits.ip },
    ]
    try {
      const client = typeof redis === 'function' ? redis() : redis
      for (const counter of counters) {
        const key = `vector:rate:v1:quote:${action}:${counter.layer}:${counter.type}:${hashKeyPart(counter.value)}`
        const [count, ttl] = await client.eval(incrementScript, 1, key, limits.windowMs)
        if (Number(count) > counter.max) {
          res.set('Retry-After', String(Math.max(1, Math.ceil(Number(ttl) / 1000))))
          return res.status(429).json({ success: false, message: `Too many quote ${action} requests, please slow down.` })
        }
      }
      return next()
    } catch (error) {
      if (limits.failClosed) {
        logger.error?.(`[rate-limit] Redis unavailable action=${action}; request rejected`)
        return res.status(503).json({ success: false, message: 'Interaction service is temporarily unavailable' })
      }
      logger.warn?.(`[rate-limit] Redis unavailable action=${action}; request allowed`)
      return next()
    }
  }
}

export const quoteLikeLimiter = createQuoteInteractionLimiter({ action: 'like' })
export const quoteReadLimiter = createQuoteInteractionLimiter({ action: 'read' })
export const quoteShareLimiter = createQuoteInteractionLimiter({ action: 'share' })

// All admin API routes live under this prefix (routes/index.js mounts
// adminRoutes at '/admin' inside the '/api' router). Used both to give admin
// its own limiter and to exclude admin from the general limiter's budget.
export const ADMIN_API_PREFIX = "/api/admin";

// High-frequency playback endpoints (Phase 3 — Milestone 3). These fire on a
// fixed cadence while a video is playing (telemetry heartbeats every 10s,
// watch-history progress saves every 10s) and must NEVER be throttled into
// HTTP 429s by the strict global budget: a single active viewer generates
// ~12 req/min, so the 300/15min general limiter starts rejecting after ~25
// minutes of one playback — and after only ~12 minutes with two viewers
// behind one NAT'd IP.
export const PLAYBACK_API_PREFIXES = ["/api/telemetry", "/api/watch-history"];

// True when the request targets a high-frequency playback endpoint. Used by
// the general limiter's skip so these paths draw exclusively from their own
// dedicated budget below.
export const isPlaybackRateLimitPath = (req) => {
  const url = req.originalUrl || req.url || "";
  return PLAYBACK_API_PREFIXES.some((prefix) => url.startsWith(prefix));
};

export const isQuoteInteractionRateLimitPath = (req) => {
  const url = (req.originalUrl || req.url || '').split('?')[0]
  return /^\/api\/quotes\/[^/]+\/(?:like|read|share)$/.test(url)
}

// Strict limiter for auth/login routes — brute-force protection
export const authLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 20,                   // 20 attempts per IP per window
  message: { success: false, message: "Too many attempts, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

// Looser limiter for general API routes — abuse/scraping prevention.
// Admin API requests are SKIPPED here — they have their own, more generous
// adminLimiter below — so a dashboard burst can never exhaust the public
// budget, and public traffic can never lock an admin out of the dashboard.
// High-frequency playback endpoints (telemetry heartbeats, watch-history
// saves) are skipped for the same reason — see playbackLimiter below.
export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300,                  // 300 requests per IP per window
  message: { success: false, message: "Too many requests, please slow down." },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.originalUrl.startsWith(ADMIN_API_PREFIX) || isPlaybackRateLimitPath(req) || isQuoteInteractionRateLimitPath(req),
});

// Dedicated limiter for high-frequency playback endpoints
// (/api/telemetry/*, /api/watch-history/*). These run on a fixed cadence
// while a video plays, so their budget is sized per ACTIVE VIEWER, not per
// page: a viewer generates ~12 req/min (6 heartbeats + 6 progress saves),
// so 60/min per IP keeps ≥5 simultaneous viewers behind one NAT address
// 429-free while still bounding abuse (a raw HTTP client hammering the
// endpoint gets cut off at 20x the legitimate cadence).
export const playbackLimiter = rateLimit({
  windowMs: 60 * 1000,       // 1 minute
  max: 60,                   // 60 requests per IP per minute (~5 active viewers)
  message: { success: false, message: "Too many playback requests, please slow down." },
  standardHeaders: true,
  legacyHeaders: false,
});

// Authenticated news-report submissions have a dedicated budget so repeated
// report attempts cannot consume the general API allowance.
export const newsReportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { success: false, message: 'Too many report submissions. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
})

// Dedicated limiter for admin API routes (/api/admin/*) — sits behind the
// verifyAdmin role gate. Admin dashboards legitimately burst well past
// public traffic (multi-widget polling, bulk list/table actions), so the
// budget is 2x the general limiter.
export const adminLimiter = rateLimit({
  windowMs: 30 * 60 * 1000, // 30 minutes
  max: 1000,                  // 1000 requests per IP per window
  message: { success: false, message: "Too many admin requests, please slow down." },
  standardHeaders: true,
  legacyHeaders: false,
});
