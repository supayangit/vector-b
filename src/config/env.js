import dotenv from 'dotenv'

dotenv.config()

export const NODE_ENV = process.env.NODE_ENV || 'development'
export const IS_PRODUCTION = NODE_ENV === 'production'

export const PORT = process.env.PORT || 5000

export const DATABASE_URL = process.env.DATABASE_URL
export const DATABASE_URL_UNPOOLED = process.env.DATABASE_URL_UNPOOLED

export const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID
export const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET
export const BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET
export const BETTER_AUTH_URL = process.env.BETTER_AUTH_URL
export const FRONTEND_URL = process.env.CLIENT_URL

// Unused legacy Gmail SMTP settings retained for compatibility/diagnostics.
export const EMAIL_USER = process.env.EMAIL_USER
export const EMAIL_PASS = process.env.EMAIL_PASS
export const BREVO_API_KEY = process.env.BREVO_API_KEY
export const BREVO_SENDER_EMAIL = process.env.BREVO_SENDER_EMAIL
export const BREVO_SENDER_NAME = process.env.BREVO_SENDER_NAME

export const AWS_REGION = process.env.AWS_REGION
export const S3_ENDPOINT = process.env.S3_ENDPOINT
export const S3_BUCKET_NAME = process.env.S3_BUCKET_NAME
export const AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID
export const AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY
export const CDN_BASE_URL = process.env.CDN_BASE_URL

// Raw configured value ('' when unset). The localhost dev fallback lives in
// config/redis.js so production can distinguish "unset" from "set" and fail
// fast instead of silently pointing BullMQ at localhost.
export const REDIS_URL = (process.env.REDIS_URL || '').trim()

/**
 * Parses a positive integer env var with a fallback and a hard clamp.
 * Invalid/unset values never crash the process â€” they warn and fall back.
 */
const boundedInt = (name, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) => {
	const raw = process.env[name]
	const parsed = Number.parseInt(raw ?? '', 10)
	if (raw === undefined || raw === '' || !Number.isFinite(parsed)) {
		if (raw !== undefined && raw !== '') {
			console.warn(`[env] ${name}="${raw}" is not a valid integer â€” using default ${fallback}`)
		}
		return fallback
	}
	if (parsed < min) {
		console.warn(`[env] ${name}=${parsed} is below the minimum of ${min} â€” clamping to ${min}`)
		return min
	}
	if (parsed > max) {
		console.warn(`[env] ${name}=${parsed} exceeds the maximum of ${max} â€” clamping to ${max}`)
		return max
	}
	return parsed
}
/**
 * Parses a bounded float env var with a fallback and a hard clamp â€” the
 * floating-point counterpart of boundedInt. Invalid/unset values never crash
 * the process; they warn and fall back. Used by the Phase 3 recommendation
 * scoring weights (all of which live on 0..1 scales).
 */
const boundedFloat = (name, fallback, { min = 0, max = 1 } = {}) => {
	const raw = process.env[name]
	const parsed = Number.parseFloat(raw)
	if (raw === undefined || raw === '' || !Number.isFinite(parsed)) {
		if (raw !== undefined && raw !== '') {
			console.warn(`[env] ${name}="${raw}" is not a valid number â€” using default ${fallback}`)
		}
		return fallback
	}
	if (parsed < min) {
		console.warn(`[env] ${name}=${parsed} is below the minimum of ${min} â€” clamping to ${min}`)
		return min
	}
	if (parsed > max) {
		console.warn(`[env] ${name}=${parsed} exceeds the maximum of ${max} â€” clamping to ${max}`)
		return max
	}
	return parsed
}

// Concurrent x264 jobs each need ~1-2GB RAM on 500MB-class sources (Node 20+),
// so concurrency is clamped to a range that won't OOM small instances.
// Operators with bigger boxes should raise the cap here deliberately.
const MAX_SAFE_CONCURRENCY = 4
export const VIDEO_WORKER_CONCURRENCY = boundedInt('VIDEO_WORKER_CONCURRENCY', 1, {
	min: 1,
	max: MAX_SAFE_CONCURRENCY,
})

// How long the API waits for videoQueue.add() to be accepted by Redis before
// giving up. Bounds the damage of a Redis outage to one failed upload request
// instead of a hung request (multer file + Video doc are already committed).
export const ENQUEUE_TIMEOUT_MS = boundedInt('ENQUEUE_TIMEOUT_MS', 10000, { min: 1000 })

// Grace period given to in-flight jobs when the worker receives SIGTERM/SIGINT.
// Past this, shutdown is forced: the active job's lock expires and BullMQ's
// stall detection retries it on the next worker.
export const WORKER_SHUTDOWN_TIMEOUT_MS = boundedInt('WORKER_SHUTDOWN_TIMEOUT_MS', 30000, {
	min: 5000,
})

// Reconciliation sweep for videos stuck in "processing" (lost Redis data,
// crash between the Video save and the enqueue, lost final DB write, etc.)
export const STALE_PROCESSING_THRESHOLD_MS = boundedInt('STALE_PROCESSING_THRESHOLD_MS', 2 * 60 * 60 * 1000, {
	min: 5 * 60 * 1000,
})
export const STALE_PROCESSING_SWEEP_INTERVAL_MS = boundedInt('STALE_PROCESSING_SWEEP_INTERVAL_MS', 15 * 60 * 1000, {
	min: 60 * 1000,
})

// Recommendation feed cache TTL (Milestone 2): how long a personalized
// recommendation snapshot (e.g. a user's home feed) stays hot in Redis under
// the VECTOR:rec:* namespace before it is recomputed from PostgreSQL. Applies
// ONLY to the recommendation cache â€” BullMQ keys/connections are unaffected.
// Clamped to 1s..24h so a misconfiguration can neither thrash Redis nor pin
// stale feeds forever; invalid values warn and fall back to the default.
export const RECOMMENDATION_CACHE_TTL_SECONDS = boundedInt('RECOMMENDATION_CACHE_TTL_SECONDS', 300, {
	min: 1,
	max: 24 * 60 * 60,
})

// ---------------------------------------------------------------------------
// Recommendation scoring weights (Milestone 2 â€” Phase 3).
//
// Tuning parameters for the deterministic scoring heuristic â€” NOT empirically
// validated ML weights. Each component score is normalized to 0..1 before
// weighting, so a weight is the component's max possible contribution to the
// final score. scoringConfig.js normalizes the positive weights when their
// sum exceeds 1 (see services/recommendation/scoringConfig.js).
// ---------------------------------------------------------------------------
// Personalized components:
export const RECOMMENDATION_WEIGHT_CATEGORY = boundedFloat('RECOMMENDATION_WEIGHT_CATEGORY', 0.3)
export const RECOMMENDATION_WEIGHT_TAG = boundedFloat('RECOMMENDATION_WEIGHT_TAG', 0.25)
export const RECOMMENDATION_WEIGHT_POPULARITY = boundedFloat('RECOMMENDATION_WEIGHT_POPULARITY', 0.2)
export const RECOMMENDATION_WEIGHT_RECENCY = boundedFloat('RECOMMENDATION_WEIGHT_RECENCY', 0.1)
// Watch-next-only contextual relevance between the current video and a
// candidate (category match + tag overlap). Never applied on the home surface.
export const RECOMMENDATION_WEIGHT_CONTEXT = boundedFloat('RECOMMENDATION_WEIGHT_CONTEXT', 0.15)
// Multiplier on the 0..1 negative-preference penalty (a disliked candidate
// scores 0 penalty-free contribution minus this full weight â†’ sinks to last).
export const RECOMMENDATION_WEIGHT_NEGATIVE = boundedFloat('RECOMMENDATION_WEIGHT_NEGATIVE', 1)

// Candidate-freshness decay: RecencyScore = 0.5^(ageDays / HALF_LIFE_DAYS).
// A video exactly this many days old scores 0.5, twice this age 0.25, etc.
export const RECOMMENDATION_RECENCY_HALF_LIFE_DAYS = boundedFloat('RECOMMENDATION_RECENCY_HALF_LIFE_DAYS', 30, {
	min: 0.5,
	max: 3650,
})

// User-interest freshness: WatchHistory.watchedAt decays with this half-life
// when building affinity weights (a watch 14 days ago counts half as much as
// one today by default). This is the ONLY place watchedAt decay happens â€”
// candidate recency above is a separate signal (video age, not watch age).
export const RECOMMENDATION_AFFINITY_HALF_LIFE_DAYS = boundedFloat('RECOMMENDATION_AFFINITY_HALF_LIFE_DAYS', 14, {
	min: 0.5,
	max: 3650,
})

// How many recent WatchHistory entries (max) drive the affinity profile.
export const RECOMMENDATION_AFFINITY_MAX_WATCHED = boundedInt('RECOMMENDATION_AFFINITY_MAX_WATCHED', 50, {
	min: 1,
	max: 200,
})

// Popularity sub-blend (pool-relative log-normalized counters). The three
// weights are re-normalized to sum to 1 inside the popularity scorer, so any
// positive configuration is valid and the blend stays on a 0..1 scale.
export const RECOMMENDATION_POPULARITY_VIEWS_WEIGHT = boundedFloat('RECOMMENDATION_POPULARITY_VIEWS_WEIGHT', 0.6)
export const RECOMMENDATION_POPULARITY_LIKES_WEIGHT = boundedFloat('RECOMMENDATION_POPULARITY_LIKES_WEIGHT', 0.25)
export const RECOMMENDATION_POPULARITY_COMMENTS_WEIGHT = boundedFloat('RECOMMENDATION_POPULARITY_COMMENTS_WEIGHT', 0.15)

// Diversity: hard cap on how many ranked results may share one category
// before the rest are deferred (and only backfilled if the pool cannot fill
// the requested limit without them). 1 disables repetition entirely; raise it
// for narrower catalogs.
export const RECOMMENDATION_MAX_PER_CATEGORY = boundedInt('RECOMMENDATION_MAX_PER_CATEGORY', 5, { min: 1, max: 50 })

// Telemetry retention (Phase 3 â€” Milestone 3): age at which a playback
// telemetry session document expires via the TTL index on `lastActivityAt`.
// Keeps the collection bounded with no archival job or event log.
export const TELEMETRY_RETENTION_DAYS = boundedInt('TELEMETRY_RETENTION_DAYS', 90, {
	min: 1,
	max: 3650,
})

export const env = {
	PORT,
	NODE_ENV,
	IS_PRODUCTION,
	DATABASE_URL,
	DATABASE_URL_UNPOOLED,
	REDIS_URL,
	VIDEO_WORKER_CONCURRENCY,
	ENQUEUE_TIMEOUT_MS,
	WORKER_SHUTDOWN_TIMEOUT_MS,
	STALE_PROCESSING_THRESHOLD_MS,
	STALE_PROCESSING_SWEEP_INTERVAL_MS,
	RECOMMENDATION_CACHE_TTL_SECONDS,
	RECOMMENDATION_WEIGHT_CATEGORY,
	RECOMMENDATION_WEIGHT_TAG,
	RECOMMENDATION_WEIGHT_POPULARITY,
	RECOMMENDATION_WEIGHT_RECENCY,
	RECOMMENDATION_WEIGHT_CONTEXT,
	RECOMMENDATION_WEIGHT_NEGATIVE,
	RECOMMENDATION_RECENCY_HALF_LIFE_DAYS,
	RECOMMENDATION_AFFINITY_HALF_LIFE_DAYS,
	RECOMMENDATION_AFFINITY_MAX_WATCHED,
	RECOMMENDATION_POPULARITY_VIEWS_WEIGHT,
	RECOMMENDATION_POPULARITY_LIKES_WEIGHT,
	RECOMMENDATION_POPULARITY_COMMENTS_WEIGHT,
	RECOMMENDATION_MAX_PER_CATEGORY,
	TELEMETRY_RETENTION_DAYS,
	GOOGLE_CLIENT_ID,
	GOOGLE_CLIENT_SECRET,
	BETTER_AUTH_SECRET,
	BETTER_AUTH_URL,
	FRONTEND_URL,
	EMAIL_USER,
	EMAIL_PASS,
	BREVO_API_KEY,
	BREVO_SENDER_EMAIL,
	BREVO_SENDER_NAME,
	AWS_REGION,
	S3_ENDPOINT,
	S3_BUCKET_NAME,
	AWS_ACCESS_KEY_ID,
	AWS_SECRET_ACCESS_KEY,
	CDN_BASE_URL
}

export default env

