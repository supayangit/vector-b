import assert from 'node:assert/strict'
import request from 'supertest'
import app from '../app.js'
import { NODE_ENV } from '../config/env.js'
import { closePool } from '../config/pg.js'
import { closeQueue } from '../queues/videoQueue.js'

try {
  const response = await request(app).get('/health').timeout({ response: 12000, deadline: 15000 })
  assert.deepEqual(Object.keys(response.body).sort(), ['env', 'ok', 'postgres', 'redis', 'timestamp', 'uptimeSeconds'].sort(), 'health reports PostgreSQL readiness')
  assert.equal(response.body.env, NODE_ENV)
  assert.ok(['connected', 'unavailable'].includes(response.body.postgres))
  assert.equal(response.status, response.body.postgres === 'connected' ? 200 : 503)
  assert.equal(response.body.ok, response.status === 200)
  console.log('Health response contract assertions passed')
} finally {
  await closeQueue()
  await closePool()
}
