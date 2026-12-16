// Category velocity worker (Hybrid Velocity Category Rail).
//
// Consumes `calculate-category-velocity` jobs from category-velocity-queue
// (repeatable every 30 minutes — see queues/categoryVelocityQueue.js) and
// republishes the GUEST category rail:
//
//   watch_history (watched_at within the last 72h)
//     → join videos and video_categories → group by category_id
//     → categories query for active categories
//     → order: sticky (priorityIndex DESC) → recentViewCount DESC
//       → Fisher-Yates shuffle of the zero-velocity remainder
//     → map to the CategoryBar shape (id/name/slug/…)
//     → setGuestCategoryRail() (shared Redis key, 24h TTL safety net)
//
// Guests reading GET /api/recommendations/categories then get an O(1) Redis
// hit with this ordering (see categoryRailService.js guest path).

import { Worker } from 'bullmq'
import { createRedis, closeRedisClient, REDIS_URL } from '../config/redis.js'
import { testDatabaseConnectionWithRetry, closePool } from '../config/pg.js'
import {
	CATEGORY_VELOCITY_QUEUE_NAME,
	CATEGORY_VELOCITY_JOB_NAME,
	initCategoryVelocitySchedule,
	closeCategoryVelocityQueue,
} from '../queues/categoryVelocityQueue.js'
import { setGuestCategoryRail } from '../services/recommendation/recommendationCache.js'
import { closeRecommendationCache } from '../services/recommendation/recommendationCache.js'
import { logCrash, logProcessStartup, logSignal } from '../utils/diagnosticLogger.js'
import { getCategoryVelocity } from '../repositories/watchHistoryRepository.js'

// Velocity window: a watch counts toward category velocity when it happened
// within this many hours. Deliberately a constant — the worker runs on a
// fixed 30-minute cadence, so the window is a product decision, not a knob.
const VELOCITY_WINDOW_HOURS = 72

logProcessStartup('CategoryVelocityWorker', { queue: CATEGORY_VELOCITY_QUEUE_NAME, windowHours: VELOCITY_WINDOW_HOURS })

// Verify the process-local shared pool before registering or consuming work.
await testDatabaseConnectionWithRetry().catch(async (error) => {
	await closePool()
	logCrash('CategoryVelocityWorker', 'postgres-startup-failure', error)
	throw new Error('Category velocity worker PostgreSQL startup failed')
})
console.log('[CategoryVelocityWorker] PostgreSQL connected')
await initCategoryVelocitySchedule().catch(async (error) => {
	await Promise.allSettled([closeCategoryVelocityQueue(), closePool()])
	logCrash('CategoryVelocityWorker', 'schedule-startup-failure', error)
	throw new Error('Category velocity schedule startup failed')
})

const connection = createRedis()

/**
 * The velocity aggregation + ordering. One bounded SQL query over the
 * recent WatchHistory window (join videos → video_categories → group by
 * categoryId), one bounded category query, then in-memory ordering.
 * Missing/deleted videos drop out of the JOIN and can never contribute velocity.
 */
const calculateGuestCategoryRail = async () => {
	const since = new Date(Date.now() - VELOCITY_WINDOW_HOURS * 60 * 60 * 1000)

	const categories = await getCategoryVelocity(since)

	const sticky = []
	const velocity = []
	const rest = []
	for (const category of categories) {
		if (category.isSticky) sticky.push(category)
		else if (category.recentViewCount > 0) velocity.push(category)
		else rest.push(category)
	}

	// 1. Sticky: admin pinning, priorityIndex DESC (slug ASC as the
	//    deterministic tie-break).
	sticky.sort(
		(a, b) =>
			b.priorityIndex - a.priorityIndex || a.slug.localeCompare(b.slug)
	)
	// 2. Velocity: most recently watched categories first (deterministic
	//    tie-breaks: usageCount DESC, then slug ASC).
	velocity.sort(
		(a, b) =>
			b.recentViewCount - a.recentViewCount ||
			b.usageCount - a.usageCount ||
			a.slug.localeCompare(b.slug)
	)
	// 3. Zero-velocity remainder: Fisher-Yates shuffle (the prompt-mandated
	//    exploration rotation — refreshed on every 30-minute run).
	for (let i = rest.length - 1; i > 0; i -= 1) {
		const j = Math.floor(Math.random() * (i + 1))
		;[rest[i], rest[j]] = [rest[j], rest[i]]
	}

	const rail = [...sticky, ...velocity, ...rest]
	const stored = await setGuestCategoryRail(rail)
	return {
		total: rail.length,
		sticky: sticky.length,
		withVelocity: velocity.length,
		zeroVelocity: rest.length,
		stored,
	}
}

const worker = new Worker(
	CATEGORY_VELOCITY_QUEUE_NAME,
	async (job) => {
		console.log(
			`[BULLMQ] CategoryVelocityWorker job start job=${job.id} attempt=${job.attemptsMade || 0} workerPid=${process.pid} timestamp=${new Date().toISOString()}`
		)
		const stats = await calculateGuestCategoryRail()
		console.log(
			`[BULLMQ] CategoryVelocityWorker job completed job=${job.id} categories=${stats.total} sticky=${stats.sticky} velocity=${stats.withVelocity} zeroVelocity=${stats.zeroVelocity} stored=${stats.stored} workerPid=${process.pid} timestamp=${new Date().toISOString()}`
		)
		return stats
	},
	{
		connection,
		concurrency: 1,
	}
)

worker.on('completed', (job) => {
	console.log(
		`[BULLMQ] CategoryVelocityWorker completed job=${job.id} workerPid=${process.pid} timestamp=${new Date().toISOString()}`
	)
})

worker.on('failed', (job, error) => {
	console.error(
		`[BULLMQ] CategoryVelocityWorker failed job=${job?.id ?? 'unknown'} attempt=${job?.attemptsMade ?? '?'} error=${error?.message || String(error)} workerPid=${process.pid} timestamp=${new Date().toISOString()}`
	)
})

worker.on('error', (error) => {
	console.error(
		`[BULLMQ] CategoryVelocityWorker worker error error=${error?.message || String(error)} workerPid=${process.pid} timestamp=${new Date().toISOString()}`
	)
})

// ---- Graceful shutdown (mirrors workers/transcodeWorker.js) ----------------
let shuttingDown = false
export const shutdown = async (signal) => {
	if (shuttingDown) return
	shuttingDown = true
	logSignal('CategoryVelocityWorker', signal, { phase: 'shutdown-requested' })
	console.log(`[CategoryVelocityWorker] ${signal} received — shutting down`)
	try {
		// Drain active work first. Then close the schedule producer and its
		// independent Redis connection, the worker Redis connection, and finally
		// this process's PostgreSQL pool.
		await worker.close()
		await closeCategoryVelocityQueue()
		await closeRecommendationCache()
		await closeRedisClient(connection)
		await closePool()
		console.log('[CategoryVelocityWorker] shutdown complete')
		process.exit(0)
	} catch (error) {
		await Promise.allSettled([closeCategoryVelocityQueue(), closeRecommendationCache(), closeRedisClient(connection), closePool()])
		console.error(`[CategoryVelocityWorker] shutdown error: ${error?.message || error}`)
		process.exit(1)
	}
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

