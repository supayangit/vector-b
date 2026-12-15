// Category velocity queue (Hybrid Velocity Category Rail).
//
// A repeatable BullMQ job recalculates the GUEST category rail every 30
// minutes from 72h WatchHistory velocity (see
// workers/categoryVelocityWorker.js for the aggregation + ordering) and
// publishes it to the shared guest rail key via
// services/recommendation/recommendationCache.js (setGuestCategoryRail).
//
// Conventions deliberately mirror queues/videoQueue.js: lazy singleton Queue
// on the shared createRedis() factory, ENQUEUE_TIMEOUT_MS-bounded enqueue,
// retention pruning, and [BULLMQ] tagged logging.

import { Queue } from 'bullmq'
import { createRedis, closeRedisClient } from '../config/redis.js'
import { ENQUEUE_TIMEOUT_MS } from '../config/env.js'
import { sanitizeSensitiveOutput } from '../utils/sanitizeSensitiveOutput.js'

export const CATEGORY_VELOCITY_QUEUE_NAME = 'category-velocity-queue'
export const CATEGORY_VELOCITY_JOB_NAME = 'calculate-category-velocity'
// Every 30 minutes (cron pattern).
export const CATEGORY_VELOCITY_CRON = '*/30 * * * *'

let queueInstance = null
let queueRedisConnection = null

const defaultJobOptions = {
	// The job is idempotent and cheap (one aggregation + one category query +
	// one Redis write); two attempts with backoff cover transient Atlas/Redis
	// blips. Repeatable-job children are pruned aggressively — the newest run
	// is the only one that matters.
	attempts: 2,
	backoff: {
		type: 'exponential',
		delay: 10000,
	},
	removeOnComplete: {
		age: 24 * 60 * 60,
		count: 100,
	},
	removeOnFail: {
		age: 7 * 24 * 60 * 60,
		count: 50,
	},
}

export const getCategoryVelocityQueue = () => {
	if (!queueInstance) {
		queueRedisConnection = createRedis()
		queueInstance = new Queue(CATEGORY_VELOCITY_QUEUE_NAME, {
			connection: queueRedisConnection,
			defaultJobOptions,
		})
		queueInstance.on('error', (error) => {
			console.error(
				`[BULLMQ] categoryVelocityQueue error queue=${CATEGORY_VELOCITY_QUEUE_NAME} pid=${process.pid} error=${sanitizeSensitiveOutput(error?.message || String(error))} timestamp=${new Date().toISOString()}`
			)
		})
		console.log(
			`[BULLMQ] categoryVelocityQueue initialized queue=${CATEGORY_VELOCITY_QUEUE_NAME} pid=${process.pid} timestamp=${new Date().toISOString()}`
		)
	}
	return queueInstance
}

/**
 * Registers the repeatable velocity job (cron: every 30 minutes). Safe to
 * call on every worker boot — BullMQ dedupes repeatable jobs by name +
 * repeat options, so re-registering identical options updates in place
 * instead of duplicating the schedule.
 */
export const initCategoryVelocitySchedule = async () => {
	const queue = getCategoryVelocityQueue()
	const job = await queue.add(
		CATEGORY_VELOCITY_JOB_NAME,
		{},
		{
			repeat: {
				pattern: CATEGORY_VELOCITY_CRON,
			},
			removeOnComplete: {
				age: 24 * 60 * 60,
				count: 100,
			},
			removeOnFail: {
				age: 7 * 24 * 60 * 60,
				count: 50,
			},
		}
	)
	console.log(
		`[BULLMQ] categoryVelocity repeatable job registered queue=${CATEGORY_VELOCITY_QUEUE_NAME} job=${job.id ?? 'repeatable'} pattern=${CATEGORY_VELOCITY_CRON} pid=${process.pid} timestamp=${new Date().toISOString()}`
	)
	return job
}

/**
 * On-demand single velocity recalculation (admin/debug convenience) — bounded
 * by ENQUEUE_TIMEOUT_MS like addTranscodeJob.
 */
export async function addCategoryVelocityJob() {
	const queue = getCategoryVelocityQueue()
	const addPromise = queue.add(CATEGORY_VELOCITY_JOB_NAME, {})
	let timeoutId
	const timeoutPromise = new Promise((_, reject) => {
		timeoutId = setTimeout(() => {
			const error = new Error(
				`Timed out after ${ENQUEUE_TIMEOUT_MS}ms waiting for Redis to accept the category velocity job`
			)
			error.code = 'ENQUEUE_TIMEOUT'
			reject(error)
		}, ENQUEUE_TIMEOUT_MS)
	})
	try {
		const job = await Promise.race([addPromise, timeoutPromise])
		clearTimeout(timeoutId)
		return job
	} catch (error) {
		clearTimeout(timeoutId)
		throw error
	}
}

/** Closes the producer connection (no-op if this process never created one). */
export async function closeCategoryVelocityQueue() {
	if (queueInstance) {
		console.log(
			`[BULLMQ] closing queue=${CATEGORY_VELOCITY_QUEUE_NAME} pid=${process.pid} timestamp=${new Date().toISOString()}`
		)
		await queueInstance.close()
		await closeRedisClient(queueRedisConnection)
		queueInstance = null
		queueRedisConnection = null
	}
}

export default {
	CATEGORY_VELOCITY_QUEUE_NAME,
	CATEGORY_VELOCITY_JOB_NAME,
	CATEGORY_VELOCITY_CRON,
	getCategoryVelocityQueue,
	initCategoryVelocitySchedule,
	addCategoryVelocityJob,
	closeCategoryVelocityQueue,
}
