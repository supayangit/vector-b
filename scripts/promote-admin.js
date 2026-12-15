import 'dotenv/config'
import { closePool, query } from '../src/config/pg.js'

const email = String(process.argv[2] || '').trim().toLowerCase()
if (!email || !email.includes('@')) {
  console.error('Usage: node scripts/promote-admin.js <registered-email>')
  process.exitCode = 2
} else {
  try {
    const { rows } = await query('UPDATE "user" SET role = $1, "updatedAt" = now() WHERE lower(email) = $2 RETURNING id', ['admin', email])
    if (!rows.length) {
      console.error('No registered user found for the supplied email.')
      process.exitCode = 1
    } else {
      console.log('Existing user promoted to admin.')
    }
  } catch {
    console.error('Admin promotion failed.')
    process.exitCode = 1
  } finally {
    await closePool()
  }
}
