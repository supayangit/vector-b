import { registerHooks } from 'node:module'
import IORedis from 'ioredis'
import pg from 'pg'

const redisClients = new Set()
const redisOrigins = new Map()
const originalConnect = IORedis.prototype.connect
IORedis.prototype.connect = function (...args) {
	redisClients.add(this)
	if (!redisOrigins.has(this)) {
		const stack = new Error().stack?.split('\n') || []
		redisOrigins.set(this, stack.find((line) => /[\\/]src[\\/](workers|queues|services)[\\/]|[\\/]bullmq@/.test(line))?.trim() || 'unclassified')
	}
	return originalConnect.apply(this, args)
}

let poolEndCalls = 0
const originalPoolEnd = pg.Pool.prototype.end
pg.Pool.prototype.end = function (...args) {
	poolEndCalls += 1
	return originalPoolEnd.apply(this, args)
}

if (process.env.PHASE9_INJECT_CATEGORY_FAILURE === '1') {
	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier.endsWith('/repositories/watchHistoryRepository.js')) {
				const source = `export const getCategoryVelocity = async () => { throw new Error('phase9 injected category aggregation failure') }`
				return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
			}
			return nextResolve(specifier, context)
		},
	})
}

process.on('exit', () => {
	const states = [...redisClients].map((client) => `${client.status}@${redisOrigins.get(client)}`)
	console.log(`[phase9-worker-probe] poolEndCalls=${poolEndCalls} redisClientStates=${states.join(',') || 'none'}`)
})
