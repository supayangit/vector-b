const transientNetworkCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED'])

export const isTransientNetworkCode = (code) => transientNetworkCodes.has(code)

export const classifySuiteFailure = ({ status, output = '', errorCode = '' }) => {
  if (status === 0) return { kind: 'passed' }

  const combined = `${errorCode}\n${output}`
  const explicitCode = [...transientNetworkCodes].find((candidate) => new RegExp(`\\b${candidate}\\b`).test(combined))
  const hasNetworkContext = /getaddrinfo|network|socket|connection|\bconnect\b|connect(?:ion)? timeout/i.test(combined)
  const code = explicitCode || (hasNetworkContext && /connection terminated due to connection timeout|network timeout|connect(?:ion)? timeout/i.test(combined) ? 'ETIMEDOUT' : undefined)

  if (code && hasNetworkContext) {
    const syscall = combined.match(/syscall:\s*['"]?([a-z_]+)/i)?.[1] || combined.match(/\b(getaddrinfo|connect|read|write)\b/i)?.[1] || 'unknown'
    const errno = combined.match(/errno:\s*(-?\d+)/i)?.[1] || 'unknown'
    return { kind: 'infrastructure', code, syscall, errno }
  }

  return { kind: 'assertion' }
}

const backoffMs = [1000, 2000, 4000]

export const createConnectivityHelpers = ({ query, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = () => Date.now() }) => ({
  warmUp: async () => {
    let lastError
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await query()
        return { ok: true, attempts: attempt }
      } catch (error) {
        lastError = error
        const code = error?.code || error?.cause?.code || ''
        const output = `${error?.message || ''}\n${error?.syscall || ''}`
        const transient = isTransientNetworkCode(code) || classifySuiteFailure({ status: 1, output, errorCode: code }).kind === 'infrastructure'
        if (!transient || attempt === 3) return { ok: false, attempts: attempt, error }
        await sleep(backoffMs[attempt - 1])
      }
    }
    return { ok: false, attempts: 3, error: lastError }
  },
  waitForConnectivity: async ({ timeoutMs = 300000, intervalMs = 5000, onPoll = () => {} } = {}) => {
    const startedAt = now()
    while (true) {
      try {
        await query()
        return true
      } catch (error) {
        const code = error?.code || error?.cause?.code || ''
        const output = `${error?.message || ''}\n${error?.syscall || ''}`
        const transient = isTransientNetworkCode(code) || classifySuiteFailure({ status: 1, output, errorCode: code }).kind === 'infrastructure'
        if (!transient || now() - startedAt >= timeoutMs) return false
        await sleep(Math.min(intervalMs, timeoutMs - (now() - startedAt)))
        onPoll(now() - startedAt)
      }
    }
  },
})

export const runSuiteWithRecovery = async ({ runSuite, waitForConnectivity }) => {
  const first = await runSuite(1)
  const firstFailure = classifySuiteFailure({ status: first.status, output: first.output, errorCode: first.errorCode })
  if (firstFailure.kind !== 'infrastructure') return { ...first, attempts: 1, rerunAfterNetwork: false, failure: firstFailure }

  const recovered = await waitForConnectivity()
  if (!recovered) return { ...first, attempts: 1, rerunAfterNetwork: false, failure: firstFailure, stoppedForInfrastructure: true }

  const second = await runSuite(2)
  const secondFailure = classifySuiteFailure({ status: second.status, output: second.output, errorCode: second.errorCode })
  return {
    ...second,
    attempts: 2,
    rerunAfterNetwork: true,
    failure: secondFailure,
    stoppedForInfrastructure: secondFailure.kind === 'infrastructure',
  }
}
