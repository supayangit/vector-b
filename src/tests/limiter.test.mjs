import { FfmpegLimiter } from '../utils/ffmpegConcurrencyLimiter.js'

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

const testSequential = async () => {
  const limiter = new FfmpegLimiter(1)
  const results = []
  const times = []

  const makeTask = (label, ms) => () => new Promise((resolve) => setTimeout(() => { resolve(label) }, ms))

  const t0 = Date.now()
  const p1 = limiter.acquire(makeTask('a', 120))
  const p2 = limiter.acquire(makeTask('b', 100))
  const p3 = limiter.acquire(makeTask('c', 80))

  const r1 = await p1.then((v) => { times.push(Date.now()-t0); return v })
  const r2 = await p2.then((v) => { times.push(Date.now()-t0); return v })
  const r3 = await p3.then((v) => { times.push(Date.now()-t0); return v })

  results.push(r1, r2, r3)

  // Ensure tasks completed sequentially: each subsequent completion should be later
  if (!(times[0] < times[1] && times[1] < times[2])) {
    throw new Error('Limiter did not execute tasks sequentially: ' + JSON.stringify(times))
  }
  console.log('limiter sequential test passed', { times })
}

const testClearRejects = async () => {
  const limiter = new FfmpegLimiter(1)

  const longTask = () => new Promise((resolve) => setTimeout(() => resolve('ok'), 300))
  const queuedTask = () => new Promise((resolve) => setTimeout(() => resolve('queued'), 200))

  const p1 = limiter.acquire(longTask)
  const p2 = limiter.acquire(queuedTask)

  // Attach a temporary catch so the queued rejection is observed without
  // causing an unhandled rejection during the test.
  p2.catch(() => {})

  // Clear the queue; the queued promise should reject
  const cleared = limiter.clear()
  if (cleared !== 1) throw new Error('Expected 1 queued task to be cleared, got ' + cleared)

  const r1 = await p1
  let p2Rejected = false
  try {
    await p2
  } catch (err) {
    p2Rejected = true
  }
  if (!p2Rejected) throw new Error('Expected queued promise to be rejected after clear()')

  console.log('limiter clear test passed')
}

const run = async () => {
  await testSequential()
  await testClearRejects()
  console.log('ALL limiter tests passed')
}

run().catch((err) => {
  console.error('Limiter tests failed:', err)
  process.exit(1)
})
