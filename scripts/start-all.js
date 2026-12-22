// start:all — run the API and the transcode worker as ONE service process tree.
//
// This is required because the queue payload carries an ABSOLUTE filesystem
// path to the raw upload: the API and the worker MUST share a filesystem,
// which rules out deploying them as two separate services. This tiny
// supervisor:
//   - spawns both children from the realx-server root, so every
//     __dirname/relative "uploads/" path resolves identically and both
//     children load the same .env (dotenv resolves it from the cwd)
//   - passes the same environment object to both children, so REDIS_URL,
//     DATABASE_URL and the R2/S3 variables configured once on the
//     platform are inherited identically (audited at startup, names only)
//   - streams both children's output to this process
//   - forwards SIGTERM/SIGINT to both children and waits for their own
//     graceful cleanup before exiting (graceful on Linux/PaaS; on Windows
//     child signals terminate forcefully — fine for local dev)
//   - keeps the pair ATOMIC: if EITHER child exits (or fails to spawn)
//     outside a requested shutdown, the sibling is terminated and this
//     process exits non-zero so the platform restarts the whole service —
//     never a half-alive deployment (an API without a worker accepts
//     uploads that never transcode; a worker without an API is unreachable)

import { spawn } from 'child_process'
import path from 'path'
import { fileURLToPath } from 'url'
import { logCrash, logProcessStartup, logSignal } from '../src/utils/diagnosticLogger.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const SERVER_ROOT = path.join(__dirname, '..')

logProcessStartup('SUPERVISOR', { root: SERVER_ROOT, children: ['api', 'worker', 'cleanup-worker', 'category-velocity-worker', 'quote-image-worker'] })

// Both children, spawned relative to SERVER_ROOT.
const CHILDREN = [
	{ name: 'api', script: 'src/server.js' },
	{ name: 'worker', script: 'src/workers/transcodeWorker.js' },
	// Dedicated cleanup worker: serialized destructive work (local + cloud
	// deletes) must never share a concurrency pool with ffmpeg transcodes.
	{ name: 'cleanup-worker', script: 'src/workers/videoCleanupWorker.js' },
	// Category velocity worker: repeatable BullMQ job (every 30 min)
	// recalculates the guest category rail from 72h WatchHistory velocity and
	// publishes it to Redis (see queues/categoryVelocityQueue.js +
	// workers/categoryVelocityWorker.js).
	{ name: 'category-velocity-worker', script: 'src/workers/categoryVelocityWorker.js' },
	// Quote image variants use Sharp in their own bounded-concurrency worker;
	// they never share the FFmpeg transcode process or queue.
	{ name: 'quote-image-worker', script: 'src/workers/quoteImageWorker.js' },
]

// How long a forwarded shutdown may take before remaining children are
// force-killed. Must stay BELOW the platform kill window (Render ~30s after
// SIGTERM) and ABOVE the worker's WORKER_SHUTDOWN_TIMEOUT_MS (default 30s)
// for in-flight ffmpeg jobs to finish gracefully — tune the two together;
// WORKER_SHUTDOWN_TIMEOUT_MS=20000 fits this default with margin.
const SHUTDOWN_TIMEOUT_MS = (() => {
	const raw = Number.parseInt(process.env.SUPERVISOR_SHUTDOWN_TIMEOUT_MS ?? '', 10)
	if (Number.isFinite(raw) && raw >= 5000 && raw <= 120000) return raw
	if (process.env.SUPERVISOR_SHUTDOWN_TIMEOUT_MS) {
		console.warn(
			`[start:all] SUPERVISOR_SHUTDOWN_TIMEOUT_MS="${process.env.SUPERVISOR_SHUTDOWN_TIMEOUT_MS}" is not a sane value (5000-120000) — using default 25000`
		)
	}
	return 25000
})()

// Environment variables that must reach BOTH children. Logged as NAMES ONLY —
// values are secrets. The API and worker each run their own fail-fast
// validation at boot (config/redis.js, config/envValidation.js); this audit
// just makes a platform-level misconfiguration obvious immediately.
const CRITICAL_ENV_VARS = [
	'NODE_ENV',
	'REDIS_URL',
	'DATABASE_URL',
	'S3_ENDPOINT',
	'S3_BUCKET_NAME',
	'AWS_ACCESS_KEY_ID',
	'AWS_SECRET_ACCESS_KEY',
	'CDN_BASE_URL',
]

const auditEnv = () => {
	const present = CRITICAL_ENV_VARS.filter((name) => (process.env[name] ?? '').trim() !== '')
	const missing = CRITICAL_ENV_VARS.filter((name) => !present.includes(name))
	console.log(`[start:all] env inherited by both children — set: ${present.join(', ') || '(none)'}`)
	if (missing.length) {
		let message = `[start:all] env audit — MISSING: ${missing.join(', ')}`
		if (process.env.NODE_ENV === 'production') {
			message +=
				' (REDIS_URL and DATABASE_URL are required in production — the children will fail fast at boot without them)'
		}
		console.warn(message)
	}
}

// ---- supervisor state -------------------------------------------------------
// Liveness is tracked via the 'exit'/'error' events (a name is removed from
// `running` when its child is definitively gone), NOT via child.killed /
// exitCode probes: child.killed is set the moment kill() is CALLED, not when
// the child actually exits, so probing it caused premature supervisor exits
// while a sibling was still shutting down.
const children = new Map() // name -> { child, settled }
const running = new Set() // names of children not yet definitively exited
let shutdownSignal = null // set once THIS process initiates a shutdown
let fatalExitCode = null // non-null => a child failed unexpectedly
let backstopTimer = null

const killAll = (signal = 'SIGTERM') => {
	for (const [name, entry] of children) {
		if (running.has(name)) {
			try {
				console.warn(`[SUPERVISOR] sending ${signal} to child=${name} pid=${entry.child.pid} reason=${shutdownSignal ? 'shutdown' : 'child-failure'} timestamp=${new Date().toISOString()}`)
				entry.child.kill(signal)
			} catch {
				// already gone
			}
		}
	}
}

const finish = () => {
	if (backstopTimer) {
		clearTimeout(backstopTimer)
		backstopTimer = null
	}
	const code = fatalExitCode ?? 0
	console.log(`[SUPERVISOR] all children exited — final exit code ${code} pid=${process.pid} timestamp=${new Date().toISOString()}`)
	process.exit(code)
}

const maybeFinish = () => {
	if (running.size > 0) return
	finish()
}

// Backstop so a hung child cannot strand the supervisor past the platform's
// own kill window (Render force-kills ~30s after SIGTERM).
const armBackstop = () => {
	if (backstopTimer) return
	backstopTimer = setTimeout(() => {
		console.error(
			`[start:all] children did not exit within ${SHUTDOWN_TIMEOUT_MS}ms — force-killing the remainder`
		)
		killAll('SIGKILL')
		// Give the SIGKILLed children a moment to emit their exit events, then
		// leave regardless. On a requested shutdown this still exits 0; on an
		// unexpected failure it keeps the propagated non-zero code.
		setTimeout(finish, 1000).unref?.()
	}, SHUTDOWN_TIMEOUT_MS)
	backstopTimer.unref?.()
}

// Shared path for "one member of the pair is gone unexpectedly": stop the
// sibling and remember to exit non-zero (the child's own code when it
// crashed, 1 when it exited cleanly-but-unexpectedly — a half-alive service
// must always look like a failure to the platform).
const failBecauseChildDied = (name, code) => {
	fatalExitCode = typeof code === 'number' && code !== 0 ? code : 1
	shutdownSignal = 'SIGTERM'
	console.error(
		`[SUPERVISOR] child=${name} exited unexpectedly (code=${code}) — stopping the sibling and exiting non-zero so the service restarts as a whole`
	)
	killAll('SIGTERM')
	armBackstop()
	maybeFinish()
}

const startChild = ({ name, script }) => {
	const child = spawn(process.execPath, [script], {
		cwd: SERVER_ROOT,
		env: process.env,
		stdio: ['ignore', 'inherit', 'inherit'],
		windowsHide: true,
	})
	const entry = { child, settled: false }
	children.set(name, entry)
	running.add(name)
	console.log(`[SUPERVISOR] started child=${name} pid=${child.pid} script=${script} timestamp=${new Date().toISOString()}`)

	const settle = () => {
		entry.settled = true
		running.delete(name)
	}

	child.on('exit', (code, signal) => {
		if (entry.settled) return
		settle()
		console.log(`[SUPERVISOR] child=${name} pid=${child.pid} exited code=${code} signal=${signal ?? 'none'} timestamp=${new Date().toISOString()}`)
		if (shutdownSignal !== null) {
			// Requested shutdown or fatal-response — just wait for the rest.
			maybeFinish()
			return
		}
		failBecauseChildDied(name, code)
	})

	child.on('close', (code, signal) => {
		console.log(`[SUPERVISOR] child=${name} pid=${child.pid} closed code=${code} signal=${signal ?? 'none'} timestamp=${new Date().toISOString()}`)
	})

	child.on('error', (err) => {
		if (entry.settled) return
		if (child.pid !== undefined) {
			console.error(`[SUPERVISOR] child=${name} pid=${child.pid} runtime error=${err?.message || String(err)} timestamp=${new Date().toISOString()}`)
			return
		}
		settle()
		if (shutdownSignal !== null) return
		console.error(`[SUPERVISOR] failed to start child=${name}: ${err?.message || String(err)}`)
		failBecauseChildDied(name, null)
	})
}

// ---- shutdown plumbing ------------------------------------------------------
const requestShutdown = (signal) => {
	if (shutdownSignal !== null) return
	shutdownSignal = signal
	logSignal('SUPERVISOR', signal, { phase: 'shutdown-requested', children: [...children.keys()].join(',') || '(none)' })
	console.log(
		`[SUPERVISOR] ${signal} received — forwarding to api + worker, waiting up to ${SHUTDOWN_TIMEOUT_MS}ms for graceful shutdown`
	)
	killAll(signal)
	armBackstop()
	maybeFinish() // both may already be gone
}

process.on('SIGTERM', () => requestShutdown('SIGTERM'))
process.on('SIGINT', () => requestShutdown('SIGINT'))
process.on('SIGQUIT', () => requestShutdown('SIGQUIT'))
process.on('uncaughtException', (error) => {
	logCrash('SUPERVISOR', 'uncaughtException', error, { phase: 'runtime' })
})
process.on('unhandledRejection', (reason) => {
	logCrash('SUPERVISOR', 'unhandledRejection', reason instanceof Error ? reason : new Error(String(reason)), { phase: 'runtime' })
})
process.on('exit', (code) => {
	console.log(`[SUPERVISOR] exiting pid=${process.pid} finalExitCode=${code} timestamp=${new Date().toISOString()}`)
	for (const [name, entry] of children) {
		if (running.has(name)) {
			try {
				console.warn(`[SUPERVISOR] force-killing orphaned child=${name} pid=${entry.child.pid} signal=SIGKILL timestamp=${new Date().toISOString()}`)
				entry.child.kill('SIGKILL')
			} catch {
				// already gone
			}
		}
	}
})

// ---- boot -------------------------------------------------------------------
console.log(`[start:all] supervisor pid ${process.pid} — grace ${SHUTDOWN_TIMEOUT_MS}ms — root ${SERVER_ROOT} at ${new Date().toISOString()}`)
auditEnv()
for (const spec of CHILDREN) startChild(spec)

