import assert from 'node:assert/strict'
import { closePool } from '../config/pg.js'
import { createPgFixtures } from './helpers/pgFixtures.mjs'

const fixtures = createPgFixtures('fixture-check')
try {
  const user = await fixtures.user()
  const admin = await fixtures.admin()
  const category = await fixtures.category()
  const tag = await fixtures.tag()
  const video = await fixtures.video(user._id, { categoryIds: [category._id], tagIds: [tag._id] })
  await fixtures.comment(video._id, user._id)
  await fixtures.telemetry(video._id)
  assert.equal(user._id.length, 24)
  assert.equal(admin.role, 'admin')
  await fixtures.cleanup()
  console.log('PostgreSQL test fixture verification passed (owned rows cleaned).')
} finally {
  await fixtures.cleanup()
  await closePool()
}
