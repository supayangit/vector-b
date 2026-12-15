import assert from 'node:assert/strict'
import { closePool, getPool, testDatabaseConnection, withTransaction } from '../config/pg.js'

try {
  const firstPool = getPool()
  assert.equal(getPool(), firstPool, 'getPool reuses the process pool')

  const health = await testDatabaseConnection()
  assert.deepEqual(health, { ok: true })

  const committed = await withTransaction(async (client) => {
    await client.query('CREATE TEMP TABLE phase3_commit_probe (value integer) ON COMMIT DROP')
    await client.query('INSERT INTO phase3_commit_probe (value) VALUES ($1)', [7])
    const result = await client.query('SELECT value FROM phase3_commit_probe')
    return result.rows[0].value
  })
  assert.equal(committed, 7, 'transaction callback result is committed')

  const rollbackMarker = new Error('intentional rollback probe')
  await assert.rejects(
    withTransaction(async (client) => {
      await client.query('CREATE TEMP TABLE phase3_rollback_probe (value integer) ON COMMIT DROP')
      await client.query('INSERT INTO phase3_rollback_probe (value) VALUES ($1)', [9])
      throw rollbackMarker
    }),
    (error) => error === rollbackMarker
  )

  await assert.doesNotReject(testDatabaseConnection(), 'pool remains usable after rollback')
  await closePool()
  await closePool()
  console.log('PostgreSQL connection tests passed')
} catch (error) {
  const cause = error?.cause
  const nestedCause = Array.isArray(cause?.errors) ? cause.errors[0] : cause
  const code = typeof nestedCause?.code === 'string' ? nestedCause.code : 'unknown'
  const syscall = typeof nestedCause?.syscall === 'string' ? nestedCause.syscall : 'n/a'
  const errno = typeof nestedCause?.errno === 'number' ? nestedCause.errno : 'n/a'
  console.error(`PostgreSQL connection tests failed (code=${code}, syscall=${syscall}, errno=${errno})`)
  process.exitCode = 1
} finally {
  try {
    await closePool()
  } catch {
    process.exitCode = 1
  }
}
