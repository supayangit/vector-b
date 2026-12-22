import { Worker } from 'bullmq'
import { createRedis, REDIS_URL, describeRedisUrl } from '../config/redis.js'
import { closePool, testDatabaseConnectionWithRetry } from '../config/pg.js'
import { closeImageQueue, getImageQueue, IMAGE_QUEUE_NAME } from '../queues/imageProcessingQueue.js'
import { markVisualAsset } from '../repositories/quoteVisualAssetRepository.js'
import { processVisualAssetJob, recoverQueuedVisualAssets } from '../services/image/quoteVisualAssetService.js'
import { sanitizeSensitiveOutput } from '../utils/sanitizeSensitiveOutput.js'

await testDatabaseConnectionWithRetry()
const connection = createRedis()
const worker = new Worker(IMAGE_QUEUE_NAME, processVisualAssetJob, { connection, concurrency: 2 })
worker.on('ready', () => console.log(`[QuoteImageWorker] ready queue=${IMAGE_QUEUE_NAME} redis=${describeRedisUrl(REDIS_URL)}`))
worker.on('completed', (job, result) => console.log(`[QuoteImageWorker] completed asset=${job.data.assetId} result=${JSON.stringify(result)}`))
worker.on('failed', async (job, error) => {
  if (!job) return
  const terminal = (job.attemptsMade || 0) >= (job.opts?.attempts || 1)
  console.error(`[QuoteImageWorker] ${terminal ? 'terminal ' : ''}failure asset=${job.data.assetId} error=${sanitizeSensitiveOutput(error?.message || error)}`)
  if (terminal) await markVisualAsset(job.data.assetId, 'failed', String(error?.message || 'Image processing failed').slice(0, 1000)).catch(() => {})
  else await markVisualAsset(job.data.assetId, 'queued', null, 0).catch(() => {})
})
worker.on('stalled', async (jobId) => {
  const job = await getImageQueue().getJob(jobId).catch(() => null)
  if (job?.data?.assetId) await markVisualAsset(job.data.assetId, 'queued', null, 0).catch(() => {})
})
worker.on('error', (error) => console.error('[QuoteImageWorker] worker error:', sanitizeSensitiveOutput(error?.message || error)))

await recoverQueuedVisualAssets().catch((error) => console.error('[QuoteImageWorker] recovery failed:', error?.message || error))
const recoveryTimer = setInterval(() => {
  void recoverQueuedVisualAssets().catch((error) => console.error('[QuoteImageWorker] recovery failed:', error?.message || error))
}, 60000)
recoveryTimer.unref?.()

let shuttingDown = false
const shutdown = async (signal) => {
  if (shuttingDown) return
  shuttingDown = true
  clearInterval(recoveryTimer)
  console.log(`[QuoteImageWorker] ${signal} received; closing worker`)
  try {
    await worker.close()
    await closeImageQueue()
    if (connection.status === 'ready') await connection.quit()
    else if (connection.status !== 'end') connection.disconnect()
    await closePool()
  } catch (error) {
    console.error('[QuoteImageWorker] shutdown failed:', error?.message || error)
    process.exitCode = 1
  }
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
