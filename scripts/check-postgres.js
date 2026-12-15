import { closePool, testDatabaseConnection } from '../src/config/pg.js'

try {
  await testDatabaseConnection()
  console.log('PostgreSQL connection check succeeded')
} catch {
  console.error('PostgreSQL connection check failed')
  process.exitCode = 1
} finally {
  try {
    await closePool()
  } catch {
    console.error('PostgreSQL pool shutdown failed')
    process.exitCode = 1
  }
}
