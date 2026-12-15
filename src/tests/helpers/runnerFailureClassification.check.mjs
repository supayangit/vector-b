import assert from 'node:assert/strict'
import { classifySuiteFailure, createConnectivityHelpers, isTransientNetworkCode, runSuiteWithRecovery } from './runnerFailureClassification.mjs'

assert.deepEqual(classifySuiteFailure({ status: 0 }), { kind: 'passed' })
assert.deepEqual(classifySuiteFailure({ status: 1, output: 'AssertionError: expected 2 to equal 3' }), { kind: 'assertion' })
assert.deepEqual(classifySuiteFailure({
  status: 1,
  output: 'Error: getaddrinfo ENOTFOUND test.invalid\n  errno: -3008\n  syscall: getaddrinfo',
}), { kind: 'infrastructure', code: 'ENOTFOUND', syscall: 'getaddrinfo', errno: '-3008' })
assert.deepEqual(classifySuiteFailure({ status: 1, output: 'connect ECONNRESET' }), {
  kind: 'infrastructure', code: 'ECONNRESET', syscall: 'connect', errno: 'unknown',
})
assert.deepEqual(classifySuiteFailure({ status: 1, output: 'Error: Connection terminated due to connection timeout' }), {
  kind: 'infrastructure', code: 'ETIMEDOUT', syscall: 'unknown', errno: 'unknown',
})
assert.equal(isTransientNetworkCode('EAI_AGAIN'), true)
assert.equal(isTransientNetworkCode('23505'), false)

let warmQueries = 0
const warmSleeps = []
const warm = createConnectivityHelpers({
  query: async () => { warmQueries += 1; if (warmQueries < 3) throw Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' }) },
  sleep: async (ms) => warmSleeps.push(ms),
})
assert.deepEqual(await warm.warmUp(), { ok: true, attempts: 3 })
assert.deepEqual(warmSleeps, [1000, 2000])

let suiteAttempts = 0
let waits = 0
const recoveredRun = await runSuiteWithRecovery({
  runSuite: async () => { suiteAttempts += 1; return suiteAttempts === 1 ? { status: 1, output: 'getaddrinfo ENOTFOUND' } : { status: 0, output: 'ok' } },
  waitForConnectivity: async () => { waits += 1; return true },
})
assert.equal(recoveredRun.failure.kind, 'passed')
assert.equal(recoveredRun.attempts, 2)
assert.equal(recoveredRun.rerunAfterNetwork, true)
assert.equal(waits, 1)

let fakeNow = 0
let waitQueries = 0
const neverOnline = createConnectivityHelpers({
  query: async () => { waitQueries += 1; throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) },
  sleep: async (ms) => { fakeNow += ms },
  now: () => fakeNow,
})
assert.equal(await neverOnline.waitForConnectivity({ timeoutMs: 10000, intervalMs: 5000 }), false)
assert.equal(waitQueries, 3)

let assertionAttempts = 0
const assertionRun = await runSuiteWithRecovery({
  runSuite: async () => { assertionAttempts += 1; return { status: 1, output: 'AssertionError: expected 1 to equal 2' } },
  waitForConnectivity: async () => { throw new Error('must not wait after assertion') },
})
assert.equal(assertionRun.failure.kind, 'assertion')
assert.equal(assertionAttempts, 1)

let cappedAttempts = 0
const cappedRun = await runSuiteWithRecovery({
  runSuite: async () => { cappedAttempts += 1; return { status: 1, output: 'connect ECONNRESET' } },
  waitForConnectivity: async () => true,
})
assert.equal(cappedAttempts, 2)
assert.equal(cappedRun.stoppedForInfrastructure, true)

assert.equal(classifySuiteFailure({ status: 1, output: 'Connection terminated due to connection timeout' }).code, 'ETIMEDOUT')
console.log('runner resilience: 20 checks passed (warm-up retry, wait/rerun, timeout, assertion, attempt cap, timeout without code)')
