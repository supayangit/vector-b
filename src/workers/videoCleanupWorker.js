// Dedicated BullMQ Worker for admin storage cleanup — mirrors
// workers/transcodeWorker.js conventions (assertWorkerEnv fail-fast,
// PostgreSQL pool, graceful shutdown with force-exit backstop).
//
// Consumes TWO job types from video-cleanup-queue:
//   delete-video-storage  — full purge of one video (local + cloud + document)
//   cleanup-failed-video  — sweep of failed videos' local files (docs kept)
//
// Concurrency is deliberately 1: destructive filesystem/cloud work runs
// serialized, so two cleanup jobs can never interleave on the same video.

import { Worker } from 'bullmq'
import { createRedis, closeRedisClient, describeRedisUrl, REDIS_URL } from '../config/redis.js'
import { sanitizeSensitiveOutput } from '../utils/sanitizeSensitiveOutput.js'
import { testDatabaseConnectionWithRetry, closePool } from '../config/pg.js'
import { VIDEO_CLEANUP_QUEUE_NAME } from '../queues/videoCleanupQueue.js'
import { processCleanupJob } from '../services/admin/video/videoCleanupService.js'
import { WORKER_SHUTDOWN_TIMEOUT_MS } from '../config/env.js'
import { assertWorkerEnv } from '../config/envValidation.js'
import { logCrash, logProcessStartup, logSignal } from '../utils/diagnosticLogger.js'

// Fail fast on misconfiguration BEFORE opening any connections.
assertWorkerEnv()

const CLEANUP_WORKER_CONCURRENCY = 1

console.log(
	`[CleanupWorker] Starting — queue=${VIDEO_CLEANUP_QUEUE_NAME} concurrency=${CLEANUP_WORKER_CONCURRENCY} redis=${describeRedisUrl(REDIS_URL)}`
)

await testDatabaseConnectionWithRetry().catch(async (error) => {
	await closePool()
	logCrash('CleanupWorker', 'postgres-startup-failure', error)
	throw new Error('Cleanup worker PostgreSQL startup failed')
})
console.log('[CleanupWorker] PostgreSQL connected')
const connection = createRedis()

connection.on('connect', () => console.log('[REDIS] CleanupWorker Redis connected'))
connection.on('ready', () => console.log('[REDIS] CleanupWorker Redis ready'))
connection.on('reconnecting', (delay) => console.warn(`[REDIS] CleanupWorker Redis reconnecting delayMs=${delay}`))
connection.on('error', (error) => console.error('[REDIS] CleanupWorker Redis error:', sanitizeSensitiveOutput(error?.message || error)))
connection.on('close', () => console.warn('[REDIS] CleanupWorker Redis connection closed'))

const worker = new Worker(
	VIDEO_CLEANUP_QUEUE_NAME,
	async (job) => {
		console.log(`[CleanupWorker] Processing job ${job.id} (${job.name})`)
		try {
			const summary = await processCleanupJob(job)
			console.log(
				`[CleanupWorker] Job ${job.id} finished — action=${summary?.action}` +
					(summary?.cleaned !== undefined
						? ` cleaned=${summary.cleaned}/${summary.eligible} failures=${summary.failures?.length ?? 0}`
						: '')
			)
			return summary
		} catch (error) {
			// The pipelines already persisted their failure state (purge_failed /
			// per-video 'partial'); log and rethrow so BullMQ retries with backoff.
			console.error(`[CleanupWorker] Failed job ${job.id}: ${error.message}`)
			throw error
		}
	},
	{
		connection,
		concurrency: CLEANUP_WORKER_CONCURRENCY,
		// Retention is configured in queues/videoCleanupQueue.js defaultJobOptions.
	}
)

worker.on('ready', () => {
	console.log('[CleanupWorker] Worker ready')
})

worker.on('completed', (job) => {
	console.log(`[CleanupWorker] Completed job ${job.id} (${job.name})`)
})

worker.on('failed', (job, error) => {
	const jobId = job?.id || 'unknown'
	const attemptsMade = job?.attemptsMade ?? 0
	const attemptsConfigured = job?.opts?.attempts ?? 1
	const willRetry = attemptsMade < attemptsConfigured
	console.error(
		`[CleanupWorker] Job ${jobId} attempt ${attemptsMade}/${attemptsConfigured} failed${willRetry ? ' — BullMQ will retry' : ' — terminal failure'}: ${error.message}`
	)
})

// A stall means the job's lock expired mid-processing; BullMQ re-queues it.
// All cleanup steps are idempotent, so a re-run is always safe.
worker.on('stalled', (jobId) => {
	console.warn(
		`[CleanupWorker] Job ${jobId} stalled — its lock expired while processing; BullMQ will retry it. Cleanup steps are idempotent, so a re-run is safe.`
	)
})

worker.on('error', (error) => {
	console.error('[CleanupWorker] Worker error:', error)
	logCrash('CleanupWorker', 'bullmq-worker-error', error, { workerPid: process.pid })
})

let shuttingDown = false
export const shutdown = async (signal) => {
	if (shuttingDown) return
	shuttingDown = true
	logSignal('CleanupWorker', signal, { phase: 'shutdown-requested', workerPid: process.pid })
	console.log(
		`[CleanupWorker] Received ${signal} — closing worker (grace period ${WORKER_SHUTDOWN_TIMEOUT_MS}ms)`
	)
	const forceExitTimer = setTimeout(() => {
		console.error('[CleanupWorker] Grace period elapsed — forcing exit')
		process.exit(0)
	}, WORKER_SHUTDOWN_TIMEOUT_MS)
	forceExitTimer.unref?.()

	try {
		await worker.close()
		await closeRedisClient(connection)
		await closePool()
		clearTimeout(forceExitTimer)
		console.log('[CleanupWorker] Shutdown complete')
		console.log(`[PROCESS] CleanupWorker exiting pid=${process.pid} exitCode=0 timestamp=${new Date().toISOString()}`)
		process.exit(0)
	} catch (error) {
		await Promise.allSettled([closePool(), closeRedisClient(connection)])
		console.error('[CleanupWorker] Error during shutdown:', error)
		logCrash('CleanupWorker', 'shutdown-failure', error, { signal, workerPid: process.pid })
		console.log(`[PROCESS] CleanupWorker exiting pid=${process.pid} exitCode=1 timestamp=${new Date().toISOString()}`)
		process.exit(1)
	}
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGQUIT', () => shutdown('SIGQUIT'))

process.on('unhandledRejection', (reason) => {
	console.error('[CleanupWorker] Unhandled rejection:', reason)
	logCrash('CleanupWorker', 'unhandledRejection', reason instanceof Error ? reason : new Error(String(reason)), { workerPid: process.pid })
})

process.on('uncaughtException', (error) => {
	console.error('[CleanupWorker] Uncaught exception:', error)
	logCrash('CleanupWorker', 'uncaughtException', error, { workerPid: process.pid })
})

process.on('exit', (code) => {
	console.log(`[PROCESS] CleanupWorker exit pid=${process.pid} exitCode=${code} timestamp=${new Date().toISOString()}`)
})

logProcessStartup('CleanupWorker', { queue: VIDEO_CLEANUP_QUEUE_NAME, concurrency: CLEANUP_WORKER_CONCURRENCY })

console.log(`[CleanupWorker] Listening on queue ${VIDEO_CLEANUP_QUEUE_NAME}`)
