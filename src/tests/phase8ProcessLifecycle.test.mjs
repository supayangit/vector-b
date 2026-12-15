import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { sanitizeSensitiveOutput } from '../utils/sanitizeSensitiveOutput.js'

const root = fileURLToPath(new URL('../..', import.meta.url))
const run = (args, timeout = 60000) => spawnSync(process.execPath, args, {
	cwd: root,
	env: process.env,
	encoding: 'utf8',
	timeout,
	maxBuffer: 4 * 1024 * 1024,
})

for (const kind of ['transcode', 'cleanup', 'category']) {
  const result = run(['./src/tests/helpers/phase8WorkerStartupFailureChild.mjs', kind])
	const output = sanitizeSensitiveOutput(`${result.stdout || ''}\n${result.stderr || ''}`)
	assert.equal(result.error, undefined, `${kind} startup probe did not time out`)
	assert.notEqual(result.status, 0, `${kind} worker must reject invalid PostgreSQL configuration`)
	assert.match(output, /PostgreSQL connection check failed|PostgreSQL startup failed|DATABASE_URL must be a valid PostgreSQL URL/)
	assert.doesNotMatch(output, /invalid-phase8-startup-test-value|postgres(?:ql)?:\/\/|redis(?:s)?:\/\//i)
	assert.doesNotMatch(output, /Worker ready|Listening on queue/)
	console.log(`Phase 8 ${kind} invalid-PostgreSQL startup failed safely (no Redis worker started).`)
}

const api = run(['./src/tests/helpers/phase8ApiLifecycleChild.mjs'])
const apiOutput = sanitizeSensitiveOutput(`${api.stdout || ''}\n${api.stderr || ''}`)
assert.equal(api.error, undefined, `API lifecycle probe did not time out:\n${apiOutput}`)
assert.equal(api.status, 0, `API startup/readiness/shutdown probe failed:\n${apiOutput}`)
assert.match(apiOutput, /API health startup passed|ready and PostgreSQL health passed/)
assert.match(apiOutput, /API shutdown complete/)
assert.match(apiOutput, /phase8-api-probe.*poolClosedOnce=true queryRejected=true result=pass/)
assert.doesNotMatch(apiOutput, /postgres(?:ql)?:\/\/|redis(?:s)?:\/\//i)
console.log('Phase 8 API startup, readiness, shutdown, and pool-close probe passed.')
