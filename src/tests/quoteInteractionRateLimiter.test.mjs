import test from 'node:test'
import assert from 'node:assert/strict'
import { createQuoteInteractionLimiter, isQuoteInteractionRateLimitPath, QUOTE_INTERACTION_LIMITS } from '../middlewares/rateLimiter.js'
import { setQuoteLike } from '../services/quoteInteractionService.js'
import { prepareQuoteInteractionIdentity } from '../middlewares/rateLimiter.js'
import { QUOTE_GUEST_COOKIE } from '../utils/quoteGuestIdentity.js'

const memoryRedis = () => {
  const values = new Map()
  return {
    async eval(_script, _keyCount, key, windowMs) {
      const now = Date.now()
      let entry = values.get(key)
      if (!entry || entry.expiresAt <= now) entry = { count: 0, expiresAt: now + Number(windowMs) }
      entry.count += 1
      values.set(key, entry)
      return [entry.count, entry.expiresAt - now]
    },
    values,
  }
}

const request = (identity, ip = '203.0.113.5') => ({ quoteRateIdentity: identity, ip })
const response = () => ({
  headers: {}, statusCode: 200, body: null,
  set(name, value) { this.headers[name] = value; return this },
  status(value) { this.statusCode = value; return this },
  json(value) { this.body = value; return this },
})
const invoke = async (limiter, req) => {
  const res = response()
  let nextCalled = false
  await limiter(req, res, () => { nextCalled = true })
  return { res, nextCalled }
}

test('quote interaction limiter enforces shared identity and supplemental IP counters', async () => {
  const redis = memoryRedis()
  const limits = { windowMs: 60_000, identity: 2, ip: 3, failClosed: true }
  const instanceA = createQuoteInteractionLimiter({ action: 'like', limits, redis })
  const instanceB = createQuoteInteractionLimiter({ action: 'like', limits, redis })

  assert.equal((await invoke(instanceA, request({ type: 'user', value: 'user-1' }, '192.0.2.1'))).nextCalled, true)
  assert.equal((await invoke(instanceB, request({ type: 'user', value: 'user-1' }, '192.0.2.2'))).nextCalled, true)
  const blockedIdentity = await invoke(instanceA, request({ type: 'user', value: 'user-1' }, '192.0.2.3'))
  assert.equal(blockedIdentity.res.statusCode, 429)
  assert.ok(blockedIdentity.res.headers['Retry-After'])

  const ipRedis = memoryRedis()
  const ipLimiter = createQuoteInteractionLimiter({ action: 'read', limits: { ...limits, identity: 10 }, redis: ipRedis })
  await invoke(ipLimiter, request({ type: 'guest', value: 'guest-a' }, '192.0.2.9'))
  await invoke(ipLimiter, request({ type: 'guest', value: 'guest-b' }, '192.0.2.9'))
  await invoke(ipLimiter, request({ type: 'guest', value: 'guest-c' }, '192.0.2.9'))
  assert.equal((await invoke(ipLimiter, request({ type: 'guest', value: 'guest-d' }, '192.0.2.9'))).res.statusCode, 429)
})

test('like, read, and share counters use distinct action namespaces and configured policies', async () => {
  const redis = memoryRedis()
  const limits = { windowMs: 60_000, identity: 1, ip: 10, failClosed: true }
  const like = createQuoteInteractionLimiter({ action: 'like', limits, redis })
  const read = createQuoteInteractionLimiter({ action: 'read', limits, redis })
  const share = createQuoteInteractionLimiter({ action: 'share', limits, redis })
  const req = request({ type: 'guest', value: 'guest-x' })
  for (const limiter of [like, read, share]) assert.equal((await invoke(limiter, req)).nextCalled, true)
  assert.equal((await invoke(read, req)).res.statusCode, 429)
  assert.equal(QUOTE_INTERACTION_LIMITS.like.identity, 60)
  assert.equal(QUOTE_INTERACTION_LIMITS.read.identity, 60)
  assert.equal(QUOTE_INTERACTION_LIMITS.share.identity, 60)
})

test('interaction routes draw only from their dedicated distributed budgets', () => {
  assert.equal(isQuoteInteractionRateLimitPath({ originalUrl: '/api/quotes/abc/read?source=article' }), true)
  assert.equal(isQuoteInteractionRateLimitPath({ originalUrl: '/api/quotes/abc/share' }), true)
  assert.equal(isQuoteInteractionRateLimitPath({ originalUrl: '/api/quotes/abc/like' }), true)
  assert.equal(isQuoteInteractionRateLimitPath({ originalUrl: '/api/quotes/abc/save' }), false)
})

test('Redis failures reject likes and fail open for reads and shares without exposing internals', async () => {
  const brokenRedis = { eval: async () => { throw new Error('secret redis host and password') } }
  const logged = []
  const logger = { error: (message) => logged.push(message), warn: (message) => logged.push(message) }
  for (const action of ['read', 'share']) {
    const result = await invoke(createQuoteInteractionLimiter({ action, redis: brokenRedis, logger }), request({ type: 'guest', value: 'guest-x' }))
    assert.equal(result.nextCalled, true)
  }
  const like = await invoke(createQuoteInteractionLimiter({ action: 'like', redis: brokenRedis, logger }), request({ type: 'user', value: 'user-x' }))
  assert.equal(like.res.statusCode, 503)
  assert.equal(JSON.stringify(like.res.body).includes('secret'), false)
  assert.equal(logged.length, 3)
})

test('fixed-window counters expire and reset', async () => {
  const redis = memoryRedis()
  const limiter = createQuoteInteractionLimiter({ action: 'share', limits: { windowMs: 12, identity: 1, ip: 5, failClosed: false }, redis })
  const req = request({ type: 'guest', value: 'guest-expiry' })
  assert.equal((await invoke(limiter, req)).nextCalled, true)
  assert.equal((await invoke(limiter, req)).res.statusCode, 429)
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal((await invoke(limiter, req)).nextCalled, true)
})

test('false like requests are rejected before database access', async () => {
  await assert.rejects(setQuoteLike({
    quoteId: '9c1b7137-b723-43f7-8c79-cb2f988aad04',
    userId: 'user-1',
    liked: false,
  }), { statusCode: 400, message: 'Unlike requests are not supported; likes are permanent' })
})

test('invalid guest cookie is replaced with a new server-issued identity', () => {
  const req = { cookies: { [QUOTE_GUEST_COOKIE]: 'attacker-chosen-guest-id' } }
  const res = {
    cookie(name, value) { this.issued = { name, value } },
    status(value) { this.statusCode = value; return this },
    json(value) { this.body = value; return this },
  }
  let nextCalled = false
  prepareQuoteInteractionIdentity(req, res, () => { nextCalled = true })
  assert.equal(nextCalled, true)
  assert.equal(req.quoteRateIdentity.type, 'guest')
  assert.notEqual(req.quoteRateIdentity.value, 'attacker-chosen-guest-id')
  assert.equal(res.issued.name, QUOTE_GUEST_COOKIE)
  assert.match(res.issued.value, /^[0-9a-f-]+\./i)
})
