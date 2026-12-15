import { Worker } from 'bullmq'
import { getPool } from '../../config/pg.js'

const kind = process.argv[2]
const entry = kind === 'transcode' ? '../../workers/transcodeWorker.js' : kind === 'cleanup' ? '../../workers/videoCleanupWorker.js' : null
if (!entry) throw new Error('worker kind must be transcode or cleanup')

const pool = getPool()
const originalEnd = pool.end.bind(pool)
let poolEndCalls = 0
pool.end = (...args) => { poolEndCalls += 1; return originalEnd(...args) }
const originalWorkerClose = Worker.prototype.close
let workerCloseCompleted = false
Worker.prototype.close = async function (...args) {
  const result = await originalWorkerClose.apply(this, args)
  workerCloseCompleted = true
  return result
}
const realExit = process.exit.bind(process)
let exitIntercepted = false
process.exit = (code = 0) => {
  if (exitIntercepted) return
  exitIntercepted = true
  void (async () => {
    let queryAfterCloseRejected = false
    try { await pool.query('SELECT 1') } catch { queryAfterCloseRejected = true }
    const ok = code === 0 && poolEndCalls === 1 && workerCloseCompleted && queryAfterCloseRejected
    console.log(`[worker-shutdown-probe] kind=${kind} poolClosedOnce=${poolEndCalls === 1} queryRejected=${queryAfterCloseRejected} workerCloseAwaited=${workerCloseCompleted} result=${ok ? 'pass' : 'fail'}`)
    realExit(ok ? 0 : 1)
  })()
}

const worker = await import(entry)
await worker.shutdown('TEST')
