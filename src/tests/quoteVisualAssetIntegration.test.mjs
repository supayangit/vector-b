import test from 'node:test'
import assert from 'node:assert/strict'
import { fingerprintVisualSource, makeVisualAssetKey } from '../services/image/quoteVisualAssetService.js'
import { validateVisualAssetParams } from '../controllers/admin/quoteVisualAsset.controller.js'
import { FEED_THUMBNAIL_TEMPLATE_VERSION, SOCIAL_TEMPLATE_VERSION } from '../services/image/visualAssetVersions.js'
import { isPublicSocialCard } from '../services/image/visualAssetSource.js'
import { socialCardSourceIsCurrentSql } from '../repositories/quoteVisualSourceSql.js'
import { QUOTE_SELECT } from '../repositories/quoteRepository.js'

const validId = 'f8bba2c4-5a20-4c18-87ba-a7f944dc2280'
const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this }, json(body) { this.body = body; return this } })

test('feed fingerprint changes with every post source field or renderer version', () => {
  const source = { contextImageId: validId, speakerPhotoId: validId, quote: 'First quote', speakerId: validId, speakerName: 'A', role: 'Minister',
    saidAt: '2026-12-24T00:00:00.000Z', saidWhere: 'Dhaka', verification: 'verified', status: 'published' }
  const fingerprint = fingerprintVisualSource(source, 1, 'feed-thumbnail')
  for (const change of [
    { quote: 'Changed quote' }, { speakerName: 'B' }, { role: 'Other' },
    { contextImageId: '2a8c63f9-6f9d-4e0e-b210-842b650286a7' }, { speakerPhotoId: null },
    { saidAt: '2026-12-25T00:00:00.000Z' }, { saidWhere: 'Chattogram' },
    { verification: 'fake' }, { status: 'retracted' },
  ]) assert.notEqual(fingerprintVisualSource({ ...source, ...change }, 1, 'feed-thumbnail'), fingerprint)
  assert.notEqual(fingerprintVisualSource(source, 2, 'feed-thumbnail'), fingerprint)
})

test('social fingerprint changes for every rendered quote field and force regeneration', () => {
  const source = { contextImageId: validId, quote: 'First quote', speakerId: validId, speakerName: 'A', role: 'Minister', speakerPhotoId: null,
    saidAt: '2026-12-24T00:00:00.000Z', saidWhere: 'Dhaka', verification: 'verified', status: 'published' }
  const fingerprint = fingerprintVisualSource(source, 2, 'editorial-photograph')
  for (const change of [
    { quote: 'Changed quote' }, { speakerName: 'B' }, { role: 'Other' }, { contextImageId: null },
    { speakerPhotoId: validId }, { saidAt: '2026-12-25T00:00:00.000Z' }, { saidWhere: 'Chattogram' },
    { verification: 'fake' }, { status: 'retracted' },
  ]) {
    assert.notEqual(fingerprintVisualSource({ ...source, ...change }, 2, 'editorial-photograph'), fingerprint)
  }
  assert.notEqual(fingerprintVisualSource(source, 2, 'editorial-photograph', 'forced-render'), fingerprint)
})

test('social and thumbnail versions are bumped and R2 keys include the version', () => {
  assert.equal(SOCIAL_TEMPLATE_VERSION, 3)
  assert.equal(FEED_THUMBNAIL_TEMPLATE_VERSION, 3)
  const asset = { quoteId: validId, templateId: 'editorial-photograph', version: 3, id: validId, sourceFingerprint: 'source' }
  assert.match(makeVisualAssetKey(asset), /editorial-photograph-v3/u)
  assert.notEqual(makeVisualAssetKey(asset), makeVisualAssetKey({ ...asset, version: 1 }))
})

const publicSource = {
  quote: 'Verified quote', speakerId: validId, speakerName: 'A', role: 'Minister',
  contextImageId: '2a8c63f9-6f9d-4e0e-b210-842b650286a7', speakerPhotoId: 'f8bba2c4-5a20-4c18-87ba-a7f944dc2280',
  saidAt: '2026-12-24T00:00:00.000Z', saidWhere: 'Dhaka', verification: 'verified', status: 'published',
}
const sourceSnapshot = (source = publicSource, version = 1, status = 'ready') => ({
  status, template_version: version, source_quote: source.quote, source_speaker_id: source.speakerId,
  source_speaker_name: source.speakerName, source_speaker_role: source.role,
  source_context_image_id: source.contextImageId, source_speaker_photo_id: source.speakerPhotoId,
  source_said_at: source.saidAt, source_said_where: source.saidWhere,
  source_verification: source.verification, source_status: source.status,
})

test('unchanged complete version-1 card stays public while a version-3 replacement is queued', () => {
  const oldReady = sourceSnapshot(publicSource, 1)
  const newQueued = sourceSnapshot(publicSource, 3, 'queued')
  assert.equal(isPublicSocialCard(oldReady, publicSource, SOCIAL_TEMPLATE_VERSION), true)
  assert.equal(isPublicSocialCard(newQueued, publicSource, SOCIAL_TEMPLATE_VERSION), false)
  assert.equal(isPublicSocialCard({ ...oldReady, source_status: null }, publicSource, SOCIAL_TEMPLATE_VERSION), false,
    'legacy rows without complete source snapshots are hidden')
})

test('a failed replacement cannot keep stale verified, corrected, or retracted cards public', () => {
  const oldReady = sourceSnapshot(publicSource, 1)
  const failedRegeneration = sourceSnapshot({ ...publicSource, verification: 'fake' }, 2, 'failed')
  assert.equal(isPublicSocialCard(failedRegeneration, { ...publicSource, verification: 'fake' }, SOCIAL_TEMPLATE_VERSION), false)
  assert.equal(isPublicSocialCard(oldReady, { ...publicSource, verification: 'fake' }, SOCIAL_TEMPLATE_VERSION), false,
    'verified to fake hides the previous verified image even if its replacement failed')
  assert.equal(isPublicSocialCard(oldReady, { ...publicSource, quote: 'Corrected quote' }, SOCIAL_TEMPLATE_VERSION), false,
    'a corrected quote hides the previous card')
  assert.equal(isPublicSocialCard(oldReady, { ...publicSource, status: 'retracted' }, SOCIAL_TEMPLATE_VERSION), false,
    'retraction hides the previous card')
})

test('public SQL eligibility compares snapshots with the live post and excludes incomplete snapshots', () => {
  const predicate = socialCardSourceIsCurrentSql('sc', 'q', 's')
  for (const column of [
    'source_quote', 'source_speaker_id', 'source_speaker_name', 'source_speaker_role', 'source_context_image_id', 'source_speaker_photo_id',
    'source_said_at', 'source_said_where', 'source_verification', "to_jsonb(sc)->>'source_status' IS NOT NULL",
  ]) assert.ok(predicate.includes(column), `source SQL checks ${column}`)
  assert.match(predicate, /q\.status = 'retracted'/u)
  assert.match(QUOTE_SELECT, /ORDER BY current_card\.is_primary DESC/u)
  assert.doesNotMatch(QUOTE_SELECT, /current_card\.public_primary/u)
  assert.match(QUOTE_SELECT, /current_card\.status/u)
})

test('visual asset route rejects malformed post and asset IDs with HTTP 400', () => {
  const invalidPostResponse = response()
  assert.equal(validateVisualAssetParams({ params: { id: 'not-a-uuid' } }, invalidPostResponse), false)
  assert.equal(invalidPostResponse.statusCode, 400)
  const invalidAssetResponse = response()
  assert.equal(validateVisualAssetParams({ params: { id: validId, assetId: 'bad-id' } }, invalidAssetResponse, true), false)
  assert.equal(invalidAssetResponse.statusCode, 400)
})
