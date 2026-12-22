import { spawn } from 'node:child_process'
import { logProcessStartup, logSignal } from '../src/utils/diagnosticLogger.js'

const workerSpecs = [
  { name: 'video-worker', script: 'src/workers/transcodeWorker.js' },
  { name: 'quote-image-worker', script: 'src/workers/quoteImageWorker.js' },
]
const children = new Map()
let shuttingDown = false
let exitCode = 0
let timeout

logProcessStartup('WORKER_SUPERVISOR', { children: workerSpecs.map(({ name }) => name) })

const stop = (signal = 'SIGTERM') => {
  for (const { child, settled } of children.values()) {
    if (!settled && child.exitCode == null && child.signalCode == null) child.kill(signal)
  }
}

const finishIfDone = () => {
  if ([...children.values()].some(({ child, settled }) => !settled && child.exitCode == null && child.signalCode == null)) return
  if (timeout) clearTimeout(timeout)
  process.exit(exitCode)
}

for (const spec of workerSpecs) {
  const child = spawn(process.execPath, [spec.script], { cwd: process.cwd(), env: process.env, stdio: 'inherit', windowsHide: true })
  const entry = { child, settled: false }
  children.set(spec.name, entry)
  child.on('error', (error) => {
    entry.settled = true
    console.error(`[worker-supervisor] ${spec.name} spawn failed: ${error.message}`)
    exitCode = 1
    shuttingDown = true
    stop()
    timeout = setTimeout(() => stop('SIGKILL'), 25000)
    timeout.unref?.()
  })
  child.on('exit', (code) => {
    entry.settled = true
    console.log(`[worker-supervisor] ${spec.name} exited code=${code}`)
    if (!shuttingDown) {
      exitCode = typeof code === 'number' && code !== 0 ? code : 1
      shuttingDown = true
      stop()
      timeout = setTimeout(() => stop('SIGKILL'), 25000)
      timeout.unref?.()
    }
    finishIfDone()
  })
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGQUIT']) process.on(signal, () => {
  if (shuttingDown) return
  logSignal('WORKER_SUPERVISOR', signal, { phase: 'shutdown-requested' })
  shuttingDown = true
  stop(signal)
  timeout = setTimeout(() => stop('SIGKILL'), 25000)
  timeout.unref?.()
})
