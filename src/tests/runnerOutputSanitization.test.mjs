import assert from 'node:assert/strict'
import { describeRedisUrl } from '../config/redis.js'
import { sanitizeSensitiveOutput } from '../utils/sanitizeSensitiveOutput.js'

const sample = [
  '[REDIS] connected redis=redis://default:redis-secret@cache-a.example.net:6379/0?token=redis-token',
  'TLS endpoint rediss://user:tls-secret@cache-b.internal.example:6380/2',
  'database=postgresql://app:db-secret@pg-primary.example.net:5432/app',
  'password=plain-secret username:operator host=private-cache.internal',
  'getaddrinfo ENOTFOUND redis-node.example.org',
  'connect ETIMEDOUT 10.44.2.8:6380',
].join('\n')

const sanitized = sanitizeSensitiveOutput(sample)
for (const secret of [
  'redis://', 'rediss://', 'postgresql://', 'redis-secret', 'redis-token',
  'tls-secret', 'db-secret', 'plain-secret', 'operator', 'cache-a.example.net',
  'cache-b.internal.example', 'pg-primary.example.net', 'private-cache.internal',
  'redis-node.example.org', '10.44.2.8',
]) {
  assert(!sanitized.includes(secret), `sanitized output must not contain ${secret}`)
}
assert(sanitized.includes('[redacted-connection-string]'))
assert(sanitized.includes('[redacted-host]'))
assert.equal(describeRedisUrl('rediss://default:secret@cache.example.net:6380/0'), '[redacted Redis endpoint]')
console.log('runner and production Redis output sanitization assertions passed')
