import { Queue } from 'bullmq'
import { createRedis } from '../config/redis.js'
import { ENQUEUE_TIMEOUT_MS } from '../config/env.js'
import { randomUUID } from 'node:crypto'

export const IMAGE_QUEUE_NAME = 'quote-image-processing-queue'
export const IMAGE_JOB_NAME = 'generate-quote-visual-asset'
let queue
let connection

export const getImageQueue = () => {
  if (!queue) {
    connection = createRedis()
    queue = new Queue(IMAGE_QUEUE_NAME, {
      connection,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 3000 },
        removeOnComplete: { age: 3600, count: 100 },
        removeOnFail: { age: 86400, count: 200 },
      },
    })
    queue.on('error', (error) => console.error('[imageQueue] producer error:', error?.message || error))
  }
  return queue
}

export const enqueueImageAsset = async (assetId, jobId = `quote-visual-${assetId}-${randomUUID()}`) => {
  const addPromise = getImageQueue().add(IMAGE_JOB_NAME, { assetId }, { jobId })
  let timer
  try {
    return await Promise.race([addPromise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('Timed out enqueueing image generation'), { code: 'ENQUEUE_TIMEOUT' })), ENQUEUE_TIMEOUT_MS)
    })])
  } catch (error) {
    if (error?.code === 'ENQUEUE_TIMEOUT') addPromise.then((job) => job?.remove().catch(() => {})).catch(() => {})
    throw error
  } finally {
    clearTimeout(timer)
  }
}

export const closeImageQueue = async () => {
  if (!queue) return
  await queue.close()
  if (connection?.status === 'ready') await connection.quit()
  else if (connection && connection.status !== 'end') connection.disconnect()
  queue = null
  connection = null
}
