import { Queue } from 'bullmq'
import { createRedis } from '../config/redis.js'
import { ENQUEUE_TIMEOUT_MS } from '../config/env.js'
import { sanitizeSensitiveOutput } from '../utils/sanitizeSensitiveOutput.js'

export const VIDEO_QUEUE_NAME = 'video-processing-queue'
export const VIDEO_JOB_NAME = 'transcode-hls'

// Lazily created so importing this module never opens a Redis connection:
// the API only needs a producer connection when it actually enqueues, and
// the worker process never enqueues at all — avoiding an idle duplicate
// producer connection in the worker.
let queueInstance = null
let queueRedisConnection = null

const defaultJobOptions = {
	attempts: 3,
	backoff: {
		type: 'exponential',
		delay: 5000,
	},
	removeOnComplete: {
		age: 60 * 60,
		count: 20,
	},
	removeOnFail: {
		age: 24 * 60 * 60,
		count: 50,
	},
}

export const getVideoQueue = () => {
	if (!queueInstance) {
		queueRedisConnection = createRedis()
		queueInstance = new Queue(VIDEO_QUEUE_NAME, {
			connection: queueRedisConnection,
			defaultJobOptions,
		})
		queueInstance.on('error', (error) => {
			console.error(
				`[BULLMQ] videoQueue producer error queue=${VIDEO_QUEUE_NAME} pid=${process.pid} error=${sanitizeSensitiveOutput(error?.message || String(
					error
				))} timestamp=${new Date().toISOString()}`
			)
		})
		console.log(
			`[BULLMQ] videoQueue producer initialized queue=${VIDEO_QUEUE_NAME} pid=${process.pid} timestamp=${new Date().toISOString()}`
		)
	}
	return queueInstance
}

/**
 * Enqueues one transcode-hls job. Bounded by ENQUEUE_TIMEOUT_MS so a Redis
 * outage can never hang the upload request indefinitely: on timeout the
 * request fails with a clear error (the API marks the Video failed) while
 * the underlying add() is cancelled best-effort — the orphan job is removed
 * if it only lands after the timeout already fired.
 */
export async function addTranscodeJob({ videoId, rawFilePath, rawCloudKey = null }) {
	if (!videoId) throw new Error('videoId is required')
	if (!rawFilePath) throw new Error('rawFilePath is required')

	const queue = getVideoQueue()
	console.log(
		`[BULLMQ] enqueue requested queue=${VIDEO_QUEUE_NAME} video=${videoId} pid=${process.pid} timestamp=${new Date().toISOString()}`
	)
	const payload = { videoId, rawFilePath }
	if (rawCloudKey) payload.rawCloudKey = rawCloudKey
	const addPromise = queue.add(VIDEO_JOB_NAME, payload)

	let timeoutId
	const timeoutPromise = new Promise((_, reject) => {
		timeoutId = setTimeout(() => {
			const error = new Error(
				`Timed out after ${ENQUEUE_TIMEOUT_MS}ms waiting for Redis to accept the transcode job — ` +
					'is Redis reachable at the configured REDIS_URL?'
			)
			error.code = 'ENQUEUE_TIMEOUT'
			reject(error)
		}, ENQUEUE_TIMEOUT_MS)
	})

	try {
		const job = await Promise.race([addPromise, timeoutPromise])
		clearTimeout(timeoutId)
		console.log(
			`[BULLMQ] enqueue succeeded queue=${VIDEO_QUEUE_NAME} job=${job.id} video=${videoId} pid=${process.pid} timestamp=${new Date().toISOString()}`
		)
		return job
	} catch (error) {
		clearTimeout(timeoutId)
		if (error?.code === 'ENQUEUE_TIMEOUT') {
			console.error(
				`[BULLMQ] enqueue timeout queue=${VIDEO_QUEUE_NAME} video=${videoId} timeoutMs=${ENQUEUE_TIMEOUT_MS} pid=${process.pid} timestamp=${new Date().toISOString()}`
			)
			addPromise
				.then((orphan) => {
					if (!orphan) return undefined
					console.warn(
						`[BULLMQ] late enqueue after timeout — removing orphan job ${orphan.id} (video ${videoId})`
					)
					return orphan.remove().catch(() => {})
				})
				.catch(() => {})
		}
		throw error
	}
}

/** Closes the producer connection (no-op if this process never created one). */
export async function closeQueue() {
	if (queueInstance) {
		console.log(
			`[BULLMQ] closing queue=${VIDEO_QUEUE_NAME} pid=${process.pid} timestamp=${new Date().toISOString()}`
		)
		await queueInstance.close()
		// BullMQ treats an explicitly supplied ioredis client as shared and
		// therefore does not close it from Queue.close(). This module owns the
		// producer client, so close it as part of the same lifecycle.
		if (queueRedisConnection && queueRedisConnection.status !== 'end') {
			if (queueRedisConnection.status === 'ready') await queueRedisConnection.quit()
			else queueRedisConnection.disconnect()
		}
		queueInstance = null
		queueRedisConnection = null
	}
}

export default {
	getVideoQueue,
	addTranscodeJob,
	closeQueue,
	VIDEO_QUEUE_NAME,
	VIDEO_JOB_NAME,
}
