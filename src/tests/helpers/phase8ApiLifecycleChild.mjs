import http from 'node:http'

process.env.NODE_ENV = 'development'
process.env.PORT = '0'

const { getPool } = await import('../../config/pg.js')
const pool = getPool()
const originalEnd = pool.end.bind(pool)
let poolEndCalls = 0
pool.end = (...args) => {
	poolEndCalls += 1
	return originalEnd(...args)
}

let resolveListening
const listening = new Promise((resolve) => { resolveListening = resolve })
const originalListen = http.Server.prototype.listen
http.Server.prototype.listen = function (...args) {
	const result = originalListen.apply(this, args)
	this.once('listening', () => resolveListening(this.address().port))
	return result
}

const server = await import('../../server.js')
const port = await listening
const response = await fetch(`http://127.0.0.1:${port}/health`, { headers: { connection: 'close' } })
const body = await response.json()
if (response.status !== 200 || body.ok !== true || body.postgres !== 'connected') {
	throw new Error(`API health startup assertion failed (status=${response.status})`)
}
console.log('[phase8-api-probe] ready and PostgreSQL health passed')
await server.shutdown('TEST')
let queryAfterCloseRejected = false
try { await pool.query('SELECT 1') } catch { queryAfterCloseRejected = true }
const okay = poolEndCalls === 1 && queryAfterCloseRejected
console.log(`[phase8-api-probe] poolClosedOnce=${poolEndCalls === 1} queryRejected=${queryAfterCloseRejected} result=${okay ? 'pass' : 'fail'}`)
process.exitCode = okay ? 0 : 1

// If natural exit is blocked, report resource types without inspecting or
// printing socket addresses, then terminate this diagnostic child.
const exitDiagnostic = setTimeout(() => {
	const handles = process._getActiveHandles().map((handle) => handle?.constructor?.name || 'unknown')
	const resources = process.getActiveResourcesInfo?.() || []
	console.error(`[phase8-api-probe] natural exit blocked handles=${JSON.stringify(handles)} resources=${JSON.stringify(resources)}`)
	process.exit(2)
}, 20000)
exitDiagnostic.unref()
