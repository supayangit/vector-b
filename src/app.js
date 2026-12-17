import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import helmet from "helmet";
import morgan from "morgan";
import cookieParser from "cookie-parser";
import { toNodeHandler } from "better-auth/node";

import routes from "./routes/index.js";
import corsMiddleware from "./config/corsMiddleware.js";
import { getAuth } from "./config/betterAuth.js";
import { notFoundMiddleware } from "./middlewares/notFoundMiddleware.js";
import { errorHandlerMiddleware } from "./middlewares/errorHandlerMiddleware.js";
import { noCacheMiddleware } from "./middlewares/noCacheMiddleware.js";
import { testDatabaseConnection } from "./config/pg.js";
import { getVideoQueue } from "./queues/videoQueue.js";
import { NODE_ENV } from "./config/env.js";

import { authLimiter, apiLimiter, adminLimiter, playbackLimiter } from "./middlewares/rateLimiter.js";
import { hlsAccessGuard } from "./middlewares/hlsAccessGuard.js";
import authRequestDiagnostics from "./middlewares/authRequestDiagnostics.js"; // TEMPORARY diagnostic - remove after auth investigation
import { parseSignupAvatar, signupWithAvatar } from './controllers/authSignupController.js'


const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// Render sits in front of the API, so trust a single proxy hop when reading
// X-Forwarded-* headers. This is required for express-rate-limit and Better Auth
// to resolve client IPs correctly behind a reverse proxy.
app.set('trust proxy', 1);

// 1. Core middlewares first
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));
app.use(corsMiddleware); // CORS must be parsed before Better Auth
app.use(morgan("dev"));
app.use(cookieParser());

// 2. Better Auth â€” MUST come before express.json().
//    better-auth's Node handler reads the raw request body itself;
//    if express.json() runs first it consumes the stream and auth breaks.
//    getAuth() is only called once, lazily, on first request â€” after the API
//    process has verified PostgreSQL in server.js.

// Auth routes: strict brute-force limiter (10 req / 15 min / IP),
// mounted BEFORE the better-auth handler
app.use(/^\/api\/auth\/.*$/, authLimiter);

// TEMPORARY read-only request tap (remove after auth investigation):
// observes the exact request Better Auth will process. PASSIVE by design â€”
// it never parses, pauses, or consumes the body stream (Better Auth reads
// the raw stream itself); it only listens to 'data'/'end' events.
app.use(/^\/api\/auth\/.*$/, authRequestDiagnostics);

// Custom signup endpoint accepts an optional avatar file; upload happens only
// as part of an explicit account creation request.
app.post('/api/auth/sign-up/avatar', parseSignupAvatar, signupWithAvatar);

app.all(/^\/api\/auth\/.*$/, (req, res, next) => toNodeHandler(getAuth())(req, res, next));

// 3. Body parser for everything else, mounted AFTER the auth handler.
//    EXCEPTION: Stripe webhooks need the RAW request body for signature
//    verification, so /api/billing/webhook is parsed with express.raw()
//    HERE â€” before express.json() can consume the stream (the same
//    early-parse pattern as the Better Auth handler above). The webhook
//    route itself lives in routes/billingRoutes.js.
app.use(/^\/api\/billing\/webhook\/?$/, express.raw({ type: 'application/json', limit: '1mb' }));

app.use(express.json({ limit: '1mb' })); // 1MB limit for JSON payloads

// 4. No-cache middleware for API responses.
//    High-frequency playback endpoints get their own dedicated per-minute
//    limiter (a single viewer fires ~12 req/min while watching), and the
//    general limiter skips them via isPlaybackRateLimitPath so a video
//    session can never be throttled into HTTP 429s by the strict global
//    budget. Admin API gets its own dedicated, more generous limiter, and
//    the general limiter explicitly skips /api/admin/* so the two budgets
//    stay separate: a dashboard burst can never exhaust the public budget,
//    and vice versa.
app.use("/api/telemetry", playbackLimiter);
app.use("/api/watch-history", playbackLimiter);
app.use("/api/admin", adminLimiter);
// General API routes: looser limiter (admin + playback routes excluded via skip)
app.use("/api", apiLimiter, noCacheMiddleware);

// 5. Static file serving for local HLS streams/posters (Milestone 2).
//    Phase 3 Milestone 4: premium videos' HLS streams (.m3u8/.ts under
//    /uploads/hls) are gated BEFORE static serving by the HLS access guard â€”
//    a valid signed per-video token (issued by GET /api/videos/:id/token)
//    is required; free videos and non-HLS assets (posters under
//    /uploads/posters) pass straight through. In production this staging
//    directory gets synced to S3/CDN instead â€” this route just keeps local
//    dev/self-host working without one.
app.use('/uploads/hls', hlsAccessGuard);
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));

// 6. Health check for load balancers / platform probes (NOT rate-limited).
//    Reports critical dependency status without blocking startup: PostgreSQL
//    being down flips the endpoint to 503, while a Redis blip is only
//    reported â€” uploads already fail bounded via the enqueue timeout, so a
//    Redis outage should not make the platform restart the API. The first
//    call lazily creates the queue's producer connection; later calls
//    reuse it.
app.get("/health", async (req, res) => {
  let postgres = "unavailable";
  try {
    await testDatabaseConnection({ timeoutMs: 5000 });
    postgres = "connected";
  } catch {
    // Health probes should report dependency status, not expose connection errors.
  }
  let redis = "not-initialized";
  try {
    redis = getVideoQueue().connection.status;
  } catch {
    redis = "unavailable";
  }
  const healthy = postgres === "connected";
  res.status(healthy ? 200 : 503).json({
    ok: healthy,
    env: NODE_ENV,
    uptimeSeconds: Math.round(process.uptime()),
    postgres,
    redis,
    timestamp: new Date().toISOString(),
  });
});

// 7. VECTOR routes
app.use("/api", routes);

// 8. Health/test route
app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Welcome to the VECTOR API",
  });
});

// 9. Fallback middlewares
app.use(notFoundMiddleware);
app.use(errorHandlerMiddleware);

export default app;

