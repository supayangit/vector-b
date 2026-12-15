// Redis connection factory shared by the API (queue producer) and the
// transcode worker (queue consumer). Both processes MUST point at the same
// Redis instance — each logs describeRedisUrl() at startup so operators can
// confirm they match.

import IORedis from 'ioredis'
import { REDIS_URL as CONFIGURED_REDIS_URL, IS_PRODUCTION } from './env.js'
import { sanitizeSensitiveOutput } from '../utils/sanitizeSensitiveOutput.js'

/** Validates a Redis URL without exposing its scheme, credentials, or hostname. */
export const describeRedisUrl = (url) => {
	try {
		new URL(url)
		return '[redacted Redis endpoint]'
	} catch {
		return '(unparseable REDIS_URL)'
	}
}

// Production must never silently fall back to localhost:6379: with
// maxRetriesPerRequest: null, BullMQ keeps enqueue commands pending forever
// against a dead Redis, so uploads would hang with no obvious root cause.
// Fail loudly at first import instead.
if (IS_PRODUCTION && !CONFIGURED_REDIS_URL) {
	throw new Error(
		'[redis] REDIS_URL is required when NODE_ENV=production. ' +
			'Set it to your managed Redis instance (redis://default:<password>@<host>:<port>, ' +
			'or rediss://... when the provider requires TLS). ' +
			'The localhost fallback only applies outside production.'
	)
}

// Local-dev convenience fallback. The production guard above guarantees a
// configured URL in production.
export const REDIS_URL = CONFIGURED_REDIS_URL || 'redis://localhost:6379'

if (CONFIGURED_REDIS_URL && !/^rediss?:\/\//i.test(CONFIGURED_REDIS_URL)) {
	throw new Error(
		`[redis] REDIS_URL must use the redis:// or rediss:// scheme (got: ${describeRedisUrl(CONFIGURED_REDIS_URL)}). ` +
			'Use rediss:// for TLS-managed providers (Upstash, Render, Railway, etc.).'
	)
}

// ioredis options recommended for BullMQ
const defaultOptions = {
	// Required by BullMQ: blocking worker commands must never be killed by
	// maxRetriesPerRequest rejections.
	maxRetriesPerRequest: null,
}

export const createRedis = (opts = {}) => {
	const client = new IORedis(REDIS_URL, { ...defaultOptions, ...opts })
	client.on('connect', () => {
		console.log(`[REDIS] connected pid=${process.pid} redis=${describeRedisUrl(REDIS_URL)} timestamp=${new Date().toISOString()}`)
	})
	client.on('ready', () => {
		console.log(`[REDIS] ready pid=${process.pid} redis=${describeRedisUrl(REDIS_URL)} timestamp=${new Date().toISOString()}`)
	})
	client.on('reconnecting', (delayMs) => {
		console.warn(`[REDIS] reconnecting pid=${process.pid} redis=${describeRedisUrl(REDIS_URL)} delayMs=${delayMs} timestamp=${new Date().toISOString()}`)
	})
	client.on('close', () => {
		console.warn(`[REDIS] closed pid=${process.pid} redis=${describeRedisUrl(REDIS_URL)} timestamp=${new Date().toISOString()}`)
	})
	client.on('end', () => {
		console.warn(`[REDIS] ended pid=${process.pid} redis=${describeRedisUrl(REDIS_URL)} timestamp=${new Date().toISOString()}`)
	})
	client.on('error', (err) => {
		console.error(`[REDIS] connection error pid=${process.pid} redis=${describeRedisUrl(REDIS_URL)} error=${sanitizeSensitiveOutput(err?.message || err)} timestamp=${new Date().toISOString()}`)
	})
	return client
}

/** Closes a process-owned ioredis client and waits for its socket to end. */
export const closeRedisClient = async (client, timeoutMs = 2000) => {
	if (!client || client.status === 'end') return
	if (client.status === 'ready') {
		try {
			await client.quit()
		} catch {
			client.disconnect()
		}
	} else {
		client.disconnect()
	}
	if (client.status === 'end') return
	await new Promise((resolve, reject) => {
		let timer
		const onEnd = () => {
			clearTimeout(timer)
			client.off('end', onEnd)
			resolve()
		}
		timer = setTimeout(() => {
			client.off('end', onEnd)
			reject(new Error('Redis client did not close during shutdown'))
		}, timeoutMs)
		timer.unref?.()
		client.once('end', onEnd)
		if (client.status === 'end') onEnd()
		else client.disconnect()
	})
}

export default {
	createRedis,
	closeRedisClient,
	REDIS_URL,
	describeRedisUrl,
}
