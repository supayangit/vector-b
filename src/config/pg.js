import pg from 'pg'
import { DATABASE_URL } from './env.js'
import { assertPostgresEnv } from './envValidation.js'
import { sanitizeSensitiveOutput } from '../utils/sanitizeSensitiveOutput.js'

const { Pool } = pg

let pool = null
let closePromise = null

const boundedInteger = (name, fallback, min, max) => {
  const value = Number.parseInt(process.env[name] || '', 10)
  return Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback
}

const poolConfig = () => {
  assertPostgresEnv()

  // Keep the pool small for Neon's transaction-pooled endpoint. TLS certificate
  // verification stays enabled; do not use session-level state or prepared
  // statements because a pooled connection may move between backend sessions.
  // Neon may need extra time to resume a suspended compute. Allow 15s by
  // default so the pool does not abandon that first connection after 5s.
  const connectionTimeoutMillis = boundedInteger('PG_CONNECTION_TIMEOUT_MS', 15000, 1000, 30000)
  const statementTimeout = boundedInteger('PG_STATEMENT_TIMEOUT_MS', 15000, 1000, 120000)
  const connectionUrl = new URL(DATABASE_URL)
  // Make hostname verification explicit, including when the provided Neon URL
  // uses sslmode=require (whose interpretation changes across pg versions).
  connectionUrl.searchParams.set('sslmode', 'verify-full')

  return {
    connectionString: connectionUrl.toString(),
    ssl: { rejectUnauthorized: true },
    max: boundedInteger('PG_POOL_MAX', 5, 1, 10),
    idleTimeoutMillis: boundedInteger('PG_IDLE_TIMEOUT_MS', 10000, 1000, 60000),
    connectionTimeoutMillis,
    statement_timeout: statementTimeout,
    query_timeout: statementTimeout + 1000,
  }
}

export const getPool = () => {
  if (closePromise) throw new Error('PostgreSQL pool is closing')
  if (pool) return pool

  pool = new Pool(poolConfig())
  pool.on('error', (error) => {
    const code = typeof error?.code === 'string' ? error.code : 'unknown'
    console.error(`[postgres] Idle pool client error (code=${code})`)
  })
  return pool
}

export const testDatabaseConnection = async ({ timeoutMs = 15000 } = {}) => {
  try {
    await getPool().query({ text: 'SELECT 1 AS ok', query_timeout: timeoutMs })
    return { ok: true }
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'none'
    const message = sanitizeSensitiveOutput(error?.message || 'Unknown PostgreSQL connection error')
    console.error(`[postgres] Connection check failed (code=${code}): ${message}`)
    throw new Error('PostgreSQL connection check failed', { cause: error })
  }
}

export const testDatabaseConnectionWithRetry = async ({
  attempts = 4,
  initialDelayMs = 1000,
  maxDelayMs = 5000,
  timeoutMs = 15000,
} = {}) => {
  let delayMs = initialDelayMs
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await testDatabaseConnection({ timeoutMs })
    } catch (error) {
      if (attempt === attempts) {
        throw new Error(`PostgreSQL startup check failed after ${attempts} attempts`, { cause: error })
      }
      console.warn(`[postgres] Startup connection attempt ${attempt}/${attempts} failed; retrying in ${delayMs}ms`)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      delayMs = Math.min(delayMs * 2, maxDelayMs)
    }
  }
}

export const query = (text, params = []) => getPool().query(text, params)

export const withTransaction = async (fn) => {
  if (typeof fn !== 'function') throw new TypeError('withTransaction requires a callback')
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // Preserve the original transaction failure.
    }
    throw error
  } finally {
    client.release()
  }
}

export const closePool = async () => {
  if (closePromise) {
    await closePromise
    return
  }
  if (!pool) {
    return
  }

  const closingPool = pool
  closePromise = closingPool.end().finally(() => {
    if (pool === closingPool) pool = null
    closePromise = null
  })
  await closePromise
}

export default { getPool, testDatabaseConnection, testDatabaseConnectionWithRetry, closePool, query, withTransaction }
