import assert from 'node:assert/strict'
import { generateId, isValidId, normalizeLegacyId } from '../utils/id.js'

const canonicalId = generateId()
assert.equal(isValidId(canonicalId), true)
assert.equal(normalizeLegacyId(canonicalId), canonicalId)
assert.equal(normalizeLegacyId(canonicalId.toUpperCase()), canonicalId)
for (const invalid of [null, undefined, 12, '', 'a'.repeat(23), 'a'.repeat(25), 'g'.repeat(24), 'user-identifier-1']) {
	assert.equal(isValidId(invalid), false)
	assert.equal(normalizeLegacyId(invalid), null)
}
console.log('Billing PostgreSQL ID validation passed (canonical, legacy hex case, malformed IDs).')
