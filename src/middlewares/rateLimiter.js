import rateLimit from "express-rate-limit";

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
  skip: (req) => req.originalUrl.startsWith(ADMIN_API_PREFIX) || isPlaybackRateLimitPath(req),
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

// Public quote likes allow anonymous mutations, so give them an explicit
// per-IP budget in addition to the general API limiter.
export const quoteLikeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: { success: false, message: 'Too many quote-like requests, please slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Public article reads normally send one mutation per successful page load.
export const quoteReadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: { success: false, message: 'Too many quote read requests, please slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Article share actions are explicit user interactions and use their own
// bounded budget rather than relying only on the general API limiter.
export const quoteShareLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: { success: false, message: 'Too many quote share requests, please slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
})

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
