// Phase 3 Milestone 1: Dedicated BullMQ Worker for HLS Transcoding
// Consumes transcode-hls jobs from video-processing-queue and invokes
// the existing HLS pipeline. A job is not considered complete until the
// full pipeline (HLS + cloud sync + raw cleanup) is done.

import fs from 'fs'
import path from 'node:path'
import { Worker } from 'bullmq'
import { monitorEventLoopDelay } from 'perf_hooks'
import { createRedis, describeRedisUrl, REDIS_URL } from '../config/redis.js'
import { sanitizeSensitiveOutput } from '../utils/sanitizeSensitiveOutput.js'
import { testDatabaseConnectionWithRetry, closePool } from '../config/pg.js'
import { updateVideoFields } from '../repositories/videoRepository.js'
import { isS3Configured } from '../config/s3Client.js'
import { downloadFileFromStorage } from '../services/video/storageService.js'
import { processHLS } from '../services/video/hlsService.js'
import { VIDEO_QUEUE_NAME, VIDEO_JOB_NAME } from '../queues/videoQueue.js'
import { VIDEO_WORKER_CONCURRENCY, WORKER_SHUTDOWN_TIMEOUT_MS } from '../config/env.js'
import { assertWorkerEnv } from '../config/envValidation.js'
import { logCrash, logProcessStartup, logResource, logSignal, logWorkerLoad, safePath, getActiveFfmpegProcesses } from '../utils/diagnosticLogger.js'
import { getLimiter } from '../utils/ffmpegConcurrencyLimiter.js'

// Fail fast on misconfiguration BEFORE opening any connections.
assertWorkerEnv()

const loggedLifecycleEvents = new Set()
const activeFfmpegPids = new Set()
let activeJobInfo = null

console.log(
	`[TranscodeWorker] Starting — queue=${VIDEO_QUEUE_NAME} concurrency=${VIDEO_WORKER_CONCURRENCY} redis=${describeRedisUrl(REDIS_URL)}`
)

await testDatabaseConnectionWithRetry().catch(async (error) => {
	await closePool()
	logCrash('TranscodeWorker', 'postgres-startup-failure', error)
	throw new Error('Transcode worker PostgreSQL startup failed')
})
console.log('[TranscodeWorker] PostgreSQL connected')
const connection = createRedis()

const workerLoadMonitor = setInterval(() => {
	if (!activeJobInfo) return
	logWorkerLoad({
		jobId: activeJobInfo.jobId,
		videoId: activeJobInfo.videoId,
		jobState: activeJobInfo.state || 'processing',
		stage: activeJobInfo.stage || 'processing',
		progress: activeJobInfo.progress,
		attempt: activeJobInfo.attempt,
		workerPid: process.pid,
		startedAt: activeJobInfo.startedAt,
	})
}, 7000)
workerLoadMonitor.unref?.()

logProcessStartup('TranscodeWorker', { queue: VIDEO_QUEUE_NAME, concurrency: VIDEO_WORKER_CONCURRENCY })

const resourceInterval = setInterval(() => {
	if (!activeJobInfo) return
	logResource('TranscodeWorker', {
		jobId: activeJobInfo.jobId,
		videoId: activeJobInfo.videoId,
		workerPid: process.pid,
		ffmpegPids: [...activeFfmpegPids],
	})
}, 15000)
resourceInterval.unref?.()

connection.on('connect', () => console.log('[REDIS] TranscodeWorker Redis connected'))
connection.on('ready', () => console.log('[REDIS] TranscodeWorker Redis ready'))
connection.on('reconnecting', (delay) => console.warn(`[REDIS] TranscodeWorker Redis reconnecting delayMs=${delay}`))
connection.on('error', (error) => console.error('[REDIS] TranscodeWorker Redis error:', sanitizeSensitiveOutput(error?.message || error)))
connection.on('close', () => console.warn('[REDIS] TranscodeWorker Redis connection closed'))

// Event-loop lag monitor (diagnostic only)
try {
	const h = monitorEventLoopDelay({ resolution: 20 })
	if (h && typeof h.enable === 'function') {
		h.enable()
		setInterval(() => {
			const max = Number(h.max) / 1e6 // ms
			const mean = Number(h.mean) / 1e6
			if (max > 1000 || mean > 200) {
				console.warn(`[TranscodeWorker] Event loop lag (ms) mean=${mean.toFixed(1)} max=${max.toFixed(1)}`)
			}
			h.reset()
		}, 5000).unref()
	}
} catch (err) {
	console.error('[TranscodeWorker] Failed to start event-loop monitor:', err.message)
}

const worker = new Worker(
	VIDEO_QUEUE_NAME,
	async (job) => {
		const { videoId, rawFilePath } = job.data
		const attempt = job.attemptsMade || 0
		activeJobInfo = {
			jobId: String(job.id),
			videoId: String(videoId),
			rawFileName: safePath(rawFilePath),
			attempt,
			state: 'processing',
			stage: 'processing',
			progress: 0,
			startedAt: Date.now(),
		}
		console.log(`[BULLMQ] TranscodeWorker job start job=${job.id} video=${videoId} attempt=${attempt} workerPid=${process.pid} startedAt=${new Date().toISOString()}`)

		if (!videoId || !rawFilePath) {
			throw new Error('Invalid job data: videoId and rawFilePath required')
		}

		console.log(`[BULLMQ] TranscodeWorker job processing begin job=${job.id} video=${videoId} file=${safePath(rawFilePath)}`)
		try {
			const exists = fs.existsSync(rawFilePath)
			const size = exists ? fs.statSync(rawFilePath).size : null
			console.log(`[BULLMQ] TranscodeWorker raw file check job=${job.id} video=${videoId} file=${safePath(rawFilePath)} exists=${exists} size=${size}`)
		} catch (err) {
			console.error('[BULLMQ] TranscodeWorker raw file stat failed:', err.message)
		}
		await job.updateProgress(0)

		let lastLoggedProgress = -1
		let lastLoggedAt = 0
		const progressHandler = async (percentage) => {
			const safePercentage = Math.min(100, Math.max(0, Number(percentage) || 0))
			const now = Date.now()
			activeJobInfo = { ...activeJobInfo, stage: 'transcoding', progress: safePercentage, state: 'processing' }
			if (safePercentage >= lastLoggedProgress + 5 || now - lastLoggedAt >= 15000 || safePercentage >= 95) {
				console.log(`[BULLMQ] TranscodeWorker progress job=${job.id} video=${videoId} progress=${safePercentage}% at=${new Date().toISOString()}`)
				lastLoggedProgress = safePercentage
				lastLoggedAt = now
			}
			await job.updateProgress(safePercentage)
		}

		try {
			await updateVideoFields(videoId, { status: 'processing', processingError: '', processingStage: 'processing', processingJobId: String(job.id) })

			let localPath = rawFilePath
			let downloadedTemp = false
			if (!fs.existsSync(localPath)) {
				// Attempt to obtain from durable storage when configured.
				const rawCloudKey = job.data?.rawCloudKey || null
				if (rawCloudKey && isS3Configured()) {
					try {
						const tmpDir = path.join(process.cwd(), 'uploads', 'raw')
						const tmpPath = path.join(tmpDir, `downloaded-${Date.now()}-${path.basename(localPath)}`)
						await fs.promises.mkdir(tmpDir, { recursive: true })
						await downloadFileFromStorage(rawCloudKey, tmpPath)
						localPath = tmpPath
						downloadedTemp = true
						console.log(`[BULLMQ] TranscodeWorker downloaded raw from cloud key=${rawCloudKey} to=${localPath} job=${job.id} video=${videoId}`)
					} catch (dlErr) {
						console.error(`[BULLMQ] Failed to download raw from cloud for video=${videoId} job=${job.id} key=${rawCloudKey}:`, dlErr?.message || dlErr)
						throw new Error(`Raw source missing locally and failed to download from cloud: video=${videoId} job=${job.id} key=${rawCloudKey} filename=${safePath(rawFilePath)}`)
					}
				} else {
					throw new Error(`Raw source file is missing and no durable source available: ${safePath(rawFilePath)}`)
				}
			}

			try {
				await processHLS(videoId, localPath, { onProgress: progressHandler, jobId: job.id })
			} finally {
				// Clean up a downloaded temp file after processing attempt (success/fail)
				if (downloadedTemp) {
					try { fs.unlinkSync(localPath) } catch (e) { /* ignore */ }
				}
			}
			console.log(`[BULLMQ] TranscodeWorker job end job=${job.id} video=${videoId} status=success finishedAt=${new Date().toISOString()}`)
			return { success: true, videoId }
		} catch (error) {
			console.error(`[BULLMQ] TranscodeWorker job failed job=${job.id} video=${videoId} error=${error.message}`)
			logCrash('TranscodeWorker', 'job-failure', error, { jobId: job.id, videoId })
			throw error
		} finally {
			activeJobInfo = null
		}
	},
	{
		connection,
		concurrency: VIDEO_WORKER_CONCURRENCY,
		removeOnComplete: { count: 20 },
		removeOnFail: { count: 50 },
	}
)

worker.on('ready', () => {
	console.log('[TranscodeWorker] Worker ready')
})

worker.on('active', (job) => {
	console.log(`[BULLMQ] TranscodeWorker active job=${job.id} video=${job.data?.videoId} workerPid=${process.pid}`)
})

worker.on('completed', (job) => {
	const key = `completed:${job?.id}`
	if (loggedLifecycleEvents.has(key)) return
	loggedLifecycleEvents.add(key)
	console.log(`[BULLMQ] TranscodeWorker completed job=${job.id} video=${job.data?.videoId} finishedAt=${new Date().toISOString()}`)
})

worker.on('failed', async (job, error) => {
	const jobId = job?.id || 'unknown'
	const videoId = job?.data?.videoId
	const attemptsMade = job?.attemptsMade ?? 0
	const key = `failed:${jobId}:${job?.attemptsMade}`
	if (loggedLifecycleEvents.has(key)) return
	loggedLifecycleEvents.add(key)
	console.error(`[BULLMQ] TranscodeWorker failed job=${jobId} video=${videoId} attemptsMade=${attemptsMade} error=${error.message}`)
	logCrash('TranscodeWorker', 'bullmq-failed-job', error, { jobId, videoId, attemptsMade })

	if (job && job.attemptsMade >= (job.opts?.attempts || 1)) {
		try {
			await updateVideoFields(videoId, { status: 'failed', processingError: error.message })
		} catch (dbError) {
			console.error('[TranscodeWorker] Failed to persist final failure state:', dbError)
		}
	}
})

worker.on('stalled', (jobId) => {
	const active = activeJobInfo && String(activeJobInfo.jobId) === String(jobId)
	console.warn(
		`[BULLMQ] TranscodeWorker stalled job=${jobId} workerPid=${process.pid} at=${new Date().toISOString()}` +
		`active=${active} activeStage=${activeJobInfo?.stage || 'unknown'} activeProgress=${activeJobInfo?.progress ?? 'unknown'}` +
		`lock expired while processing; BullMQ will retry it.`
	)
})

worker.on('error', (error) => {
	console.error('[BULLMQ] TranscodeWorker worker error:', error)
	logCrash('TranscodeWorker', 'bullmq-worker-error', error, { workerPid: process.pid })
})

let shuttingDown = false
export const shutdown = async (signal) => {
	if (shuttingDown) return
	shuttingDown = true
	logSignal('TranscodeWorker', signal, { phase: 'shutdown-requested', workerPid: process.pid })
	console.log(
		`[TranscodeWorker] Received ${signal} — closing worker (grace period ${WORKER_SHUTDOWN_TIMEOUT_MS}ms)`
	)
	// Force-exit backstop: past the grace period we leave anyway; the active
	// job's lock then expires and BullMQ's stall detection retries it on the
	// next worker.
	const forceExitTimer = setTimeout(() => {
		console.error('[TranscodeWorker] Grace period elapsed — forcing exit')
		process.exit(0)
	}, WORKER_SHUTDOWN_TIMEOUT_MS)
	forceExitTimer.unref?.()

	try {
		// Attempt to terminate active FFmpeg children to avoid orphaned
		// processes and to free any resources. Use the diagnostic registry to
		// find active PIDs. This is best-effort and must not throw.
		try {
			const ffmpegs = getActiveFfmpegProcesses()
			for (const p of ffmpegs) {
				try {
					process.kill(p.pid, 'SIGTERM')
					console.log(`[TranscodeWorker] Sent SIGTERM to ffmpeg pid=${p.pid}`)
				} catch (killErr) {
					console.error(`[TranscodeWorker] Failed to signal ffmpeg pid=${p.pid}:`, killErr?.message || killErr)
				}
			}
			// Clear any queued FFmpeg operations in the limiter (no-op if missing)
			try { getLimiter().clear() } catch (e) { /* ignore */ }
		} catch (e) {
			console.error('[TranscodeWorker] Error during ffmpeg cleanup:', e?.message || e)
		}
		await worker.close() // waits for the active job to finish
		await connection.quit()
		await closePool()
		clearTimeout(forceExitTimer)
		console.log('[TranscodeWorker] Shutdown complete')
		console.log(`[PROCESS] TranscodeWorker exiting pid=${process.pid} exitCode=0 timestamp=${new Date().toISOString()}`)
		process.exit(0)
	} catch (error) {
		await Promise.allSettled([closePool(), connection.quit()])
		console.error('[TranscodeWorker] Error during shutdown:', error)
		logCrash('TranscodeWorker', 'shutdown-failure', error, { signal, workerPid: process.pid })
		console.log(`[PROCESS] TranscodeWorker exiting pid=${process.pid} exitCode=1 timestamp=${new Date().toISOString()}`)
		process.exit(1)
	}
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGQUIT', () => shutdown('SIGQUIT'))

process.on('unhandledRejection', (reason) => {
	console.error('[TranscodeWorker] Unhandled rejection:', reason)
	logCrash('TranscodeWorker', 'unhandledRejection', reason instanceof Error ? reason : new Error(String(reason)), { workerPid: process.pid })
})

process.on('uncaughtException', (err) => {
	console.error('[TranscodeWorker] Uncaught exception:', err)
	logCrash('TranscodeWorker', 'uncaughtException', err, { workerPid: process.pid })
	// Allow existing handlers/shutdown logic to run; do not swallow.
})

process.on('exit', (code) => {
	console.log(`[PROCESS] TranscodeWorker exit pid=${process.pid} exitCode=${code} timestamp=${new Date().toISOString()}`)
})
