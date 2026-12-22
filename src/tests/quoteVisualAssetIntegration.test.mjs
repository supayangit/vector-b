import test from 'node:test'
import assert from 'node:assert/strict'
import { fingerprintVisualSource } from '../services/image/quoteVisualAssetService.js'
import { validateVisualAssetParams } from '../controllers/admin/quoteVisualAsset.controller.js'

const validId = 'f8bba2c4-5a20-4c18-87ba-a7f944dc2280'
const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this }, json(body) { this.body = body; return this } })

test('feed fingerprint changes only with context image identity or renderer version', () => {
  const source = { contextImageId: validId, quote: 'First quote', speakerId: validId, speakerName: 'A', role: 'Minister' }
  const fingerprint = fingerprintVisualSource(source, 1, 'feed-thumbnail')
  assert.equal(fingerprintVisualSource({ ...source, quote: 'Changed quote', speakerName: 'B', role: 'Other' }, 1, 'feed-thumbnail'), fingerprint)
  assert.notEqual(fingerprintVisualSource({ ...source, contextImageId: '2a8c63f9-6f9d-4e0e-b210-842b650286a7' }, 1, 'feed-thumbnail'), fingerprint)
  assert.notEqual(fingerprintVisualSource(source, 2, 'feed-thumbnail'), fingerprint)
})

test('social card fingerprint still changes with quote content', () => {
  const source = { contextImageId: validId, quote: 'First quote', speakerId: validId, speakerName: 'A', role: 'Minister', speakerPhotoId: null }
  assert.notEqual(fingerprintVisualSource(source, 1, 'editorial-photograph'), fingerprintVisualSource({ ...source, quote: 'Changed quote' }, 1, 'editorial-photograph'))
})

test('visual asset route rejects malformed post and asset IDs with HTTP 400', () => {
  const invalidPostResponse = response()
  assert.equal(validateVisualAssetParams({ params: { id: 'not-a-uuid' } }, invalidPostResponse), false)
  assert.equal(invalidPostResponse.statusCode, 400)
  const invalidAssetResponse = response()
  assert.equal(validateVisualAssetParams({ params: { id: validId, assetId: 'bad-id' } }, invalidAssetResponse, true), false)
  assert.equal(invalidAssetResponse.statusCode, 400)
})
