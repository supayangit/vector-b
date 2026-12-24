import { spawnSync } from 'child_process'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { closePool, getPool } from '../config/pg.js'
import { classifySuiteFailure, createConnectivityHelpers, runSuiteWithRecovery } from './helpers/runnerFailureClassification.mjs'
import { sanitizeSensitiveOutput } from '../utils/sanitizeSensitiveOutput.js'

const testDir = fileURLToPath(new URL('.', import.meta.url))
const suiteCandidates = readdirSync(testDir)
  .filter((file) => file.endsWith('.test.mjs'))
  .map((file) => `./src/tests/${file}`)

// Only reviewed suites are allowed to run. Any new test must be reviewed and
// added here explicitly. Application persistence is PostgreSQL-only.
const allowlist = new Set([
  './src/tests/pgFixtures.test.mjs',
  './src/tests/postgresConnection.test.mjs',
  './src/tests/postgresSchema.test.mjs',
  './src/tests/postgresDomainRepositories.test.mjs',
  './src/tests/postgresContentRepositories.test.mjs',
  './src/tests/limiter.test.mjs',
  './src/tests/upload_stream_static.test.mjs',
  './src/tests/exists_in_storage.test.mjs',
  './src/tests/telemetryApi.test.mjs',
  './src/tests/hlsPaywall.test.mjs',
  './src/tests/categoryRail.test.mjs',
  './src/tests/recommendationApi.test.mjs',
  './src/tests/recommendationObservability.test.mjs',
  './src/tests/candidateService.test.mjs',
  './src/tests/id.test.mjs',
  './src/tests/scoringService.test.mjs',
  './src/tests/adminActivityIdRegression.test.mjs',
  './src/tests/recommendationCache.test.mjs',
  './src/tests/billingApi.test.mjs',
  './src/tests/verifySession.test.mjs',
  './src/tests/premiumEntitlement.test.mjs',
  './src/tests/subscriptionLifecycle.test.mjs',
  './src/tests/phase7Aggregation.test.mjs',
  './src/tests/healthContract.test.mjs',
  './src/tests/quoteReadsApi.test.mjs',
  './src/tests/quoteSocialCardDownload.test.mjs',
  './src/tests/quoteSharesApi.test.mjs',
  './src/tests/phase7Http.test.mjs',
  './src/tests/phase7RepositoryUnit.test.mjs',
  './src/tests/runnerOutputSanitization.test.mjs',
  './src/tests/dashboardMetrics.test.mjs',
  './src/tests/phase7Analytics.test.mjs',
  './src/tests/phase7CategoryVelocity.test.mjs',
  './src/tests/billingIdValidation.test.mjs',
  './src/tests/phase8ProcessLifecycle.test.mjs',
])
for (const test of suiteCandidates.filter((candidate) => !allowlist.has(candidate))) {
  console.log(`SKIP ${test}: not allowlisted`)
}

// Children MUST run from the server root: dotenv resolves .env from the cwd
// and some suites open repo-relative paths like src/services/... (a bare URL
// pathname is "/C:/..." on Windows, which spawnSync rejects outright — every
// child used to fail with status null there).
const serverRoot = fileURLToPath(new URL('../..', import.meta.url))
const tests = suiteCandidates.filter((candidate) => allowlist.has(candidate))
const selectedTests = process.env.TEST_SUITE ? tests.filter((test) => test.includes(process.env.TEST_SUITE)) : tests
if (selectedTests.length === 0) throw new Error(`No test suite matches TEST_SUITE=${process.env.TEST_SUITE}`)

const results = []
const suiteTimeoutMs = Number.parseInt(process.env.TEST_SUITE_TIMEOUT_MS || '120000', 10)
const connectivity = createConnectivityHelpers({ query: () => getPool().query('SELECT 1') })
const safeOutput = sanitizeSensitiveOutput

const extendedTimeouts = new Map([
  ['/postgresContentRepositories.test.mjs', 240000],
  ['/candidateService.test.mjs', 240000],
  ['/recommendationApi.test.mjs', 300000],
  ['/recommendationObservability.test.mjs', 240000],
  ['/scoringService.test.mjs', 240000],
])
let stoppedForInfrastructure = false

try {
  for (const t of selectedTests) {
    console.log('\n=== Warming database before', t, '===')
    let warm = await connectivity.warmUp()
    if (!warm.ok) {
      const chain = []
      for (let error = warm.error, depth = 0; error && depth < 5; error = error.cause, depth += 1) chain.push(error)
      const code = chain.map((error) => error.code).find((value) => typeof value === 'string' && /^[A-Z0-9_]+$/.test(value)) || 'unknown'
      const errorClass = chain.map((error) => error?.constructor?.name).find((value) => typeof value === 'string' && /^[A-Za-z0-9_$]+$/.test(value)) || 'Error'
      const syscall = chain.map((error) => error.syscall).find((value) => typeof value === 'string' && /^[a-z_]+$/.test(value)) || 'unknown'
      const errno = chain.map((error) => error.errno).find((value) => typeof value === 'string' || typeof value === 'number') ?? 'unknown'
      console.error(`Database warm-up failed; errorClass=${errorClass} code=${code} syscall=${syscall} errno=${errno}`)
      const classification = classifySuiteFailure({ status: 1, output: warm.error?.message || '', errorCode: code })
      if (classification.kind !== 'infrastructure') {
        results.push({ test: t, status: 'FAIL (assertions)', attempts: 0, message: 'database warm-up failed with non-transient error' })
        stoppedForInfrastructure = true
        break
      }
      console.log('Warm-up is retrying database connectivity for up to five minutes.')
      const recovered = await connectivity.waitForConnectivity({ onPoll: (elapsed) => { if (elapsed % 60000 < 5000) console.log(`Connectivity wait: ${Math.floor(elapsed / 1000)}s elapsed.`) } })
      if (!recovered) {
        results.push({ test: t, status: 'INFRASTRUCTURE FAILURE (network)', attempts: 0, code: classification.code, syscall: classification.syscall, errno: classification.errno, stoppedForInfrastructure: true })
        stoppedForInfrastructure = true
        break
      }
      warm = { ok: true, attempts: warm.attempts }
    }

    console.log('\n=== Running', t, '===')
    const timeoutMs = [...extendedTimeouts].find(([suffix]) => t.endsWith(suffix))?.[1] ?? suiteTimeoutMs
    const runSuite = async () => {
      const res = spawnSync('node', [t], {
        stdio: 'pipe', cwd: serverRoot, env: process.env,
        timeout: Number.isFinite(timeoutMs) ? timeoutMs : 120000,
        killSignal: 'SIGKILL', maxBuffer: 20 * 1024 * 1024,
      })
      return {
        status: res.error ? 1 : (res.status ?? 1),
        output: `${res.stdout?.toString() || ''}${res.stderr?.toString() || ''}`,
        errorCode: res.error?.code || '',
        timedOut: res.error?.code === 'ETIMEDOUT',
      }
    }
    const outcome = await runSuiteWithRecovery({
      runSuite,
      waitForConnectivity: async () => {
        console.log(`${t}: transient network failure; waiting up to five minutes for connectivity.`)
        return connectivity.waitForConnectivity({ onPoll: (elapsed) => { if (elapsed % 60000 < 5000) console.log(`Connectivity wait: ${Math.floor(elapsed / 1000)}s elapsed.`) } })
      },
    })
    process.stdout.write(safeOutput(outcome.output || ''))
    if (outcome.failure.kind === 'passed') {
      results.push({ test: t, status: 'PASS', attempts: outcome.attempts, rerunAfterNetwork: outcome.rerunAfterNetwork })
      if (outcome.rerunAfterNetwork) console.log(`${t}: re-run after network interruption.`)
      continue
    }
    if (outcome.failure.kind === 'infrastructure') {
      results.push({ test: t, status: 'INFRASTRUCTURE FAILURE (network)', attempts: outcome.attempts, rerunAfterNetwork: outcome.rerunAfterNetwork, code: outcome.failure.code, syscall: outcome.failure.syscall, errno: outcome.failure.errno })
      if (outcome.stoppedForInfrastructure) {
        console.error(`${t}: connectivity did not recover within five minutes, or the second attempt also failed with a network error.`)
        console.error('Stopped remaining suites. After connectivity returns, run pnpm test:sweep once to clean marker fixtures.')
        stoppedForInfrastructure = true
        break
      }
    } else {
      results.push({ test: t, status: 'FAIL (assertions)', attempts: outcome.attempts, rerunAfterNetwork: outcome.rerunAfterNetwork, message: outcome.timedOut ? `timed out after ${timeoutMs}ms` : 'suite failed' })
      console.error(t, 'failed with assertion/application error')
    }
  }
} finally {
  await closePool()
}
console.log('\n=== Test summary ===')
for (const result of results) {
  console.log(`${result.status} ${result.test}${result.message ? ` (${result.message})` : ''}; attempts=${result.attempts ?? 0}${result.rerunAfterNetwork ? '; re-run after network interruption' : ''}${result.code ? ` (code=${result.code}; syscall=${result.syscall}; errno=${result.errno})` : ''}`)
}
const passed = results.filter(({ status }) => status === 'PASS').length
const assertionsFailed = results.filter(({ status }) => status === 'FAIL (assertions)').length
const infrastructureFailed = results.some(({ status }) => status === 'INFRASTRUCTURE FAILURE (network)')
const notRun = selectedTests.length - results.length
console.log(`\n${passed} passed; ${assertionsFailed} failed (assertions); ${notRun} not run (stopped by infrastructure failure); ${results.length} completed`)
console.log('Run pnpm test:sweep in dry-run mode after the suite run; interrupted attempts may have left marker fixtures.')
if (assertionsFailed || infrastructureFailed) process.exit(1)
