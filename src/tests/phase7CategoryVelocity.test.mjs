import assert from 'node:assert/strict'
import { closePool } from '../config/pg.js'
import { getCategoryVelocity } from '../repositories/watchHistoryRepository.js'
import { createPgFixtures } from './helpers/pgFixtures.mjs'

const fixtures = createPgFixtures('phase7-category-velocity')
try {
	const users = await Promise.all([fixtures.user(), fixtures.user(), fixtures.user()])
	const shared = await fixtures.category({ name: 'Shared', isSticky: true, priorityIndex: 4 })
	const second = await fixtures.category({ name: 'Second', isSticky: false })
	const zero = await fixtures.category({ name: 'Zero', isSticky: false })
	const inactive = await fixtures.category({ name: 'Inactive', isActive: false })
	const videoA = await fixtures.video(users[0]._id)
	const videoB = await fixtures.video(users[0]._id)
	await fixtures.linkVideoCategories(videoA._id, [shared._id, second._id])
	await fixtures.linkVideoCategories(videoB._id, [shared._id])
	const now = new Date()
	const recent = new Date(now.getTime() - 60 * 60 * 1000)
	const stale = new Date(now.getTime() - 80 * 60 * 60 * 1000)
	const history = [
		{ user: users[0], video: videoA, watchedAt: recent },
		{ user: users[1], video: videoA, watchedAt: recent },
		{ user: users[2], video: videoB, watchedAt: recent },
		{ user: users[0], video: videoB, watchedAt: stale },
	]
	for (const row of history) {
		await fixtures.watchHistory(row.user._id, row.video._id, { watchedAt: row.watchedAt })
	}

	// Reference of the old pipeline: count recent history by video, expand each
	// video's category membership, then return all active categories including
	// those with zero velocity.
	const byVideo = new Map()
	for (const row of history) {
		if (row.watchedAt >= new Date(now.getTime() - 72 * 60 * 60 * 1000)) {
			byVideo.set(row.video._id, (byVideo.get(row.video._id) || 0) + 1)
		}
	}
	const expectedCounts = new Map()
	for (const [videoId, count] of byVideo) {
		for (const categoryId of videoId === videoA._id ? [shared._id, second._id] : [shared._id]) {
			expectedCounts.set(categoryId, (expectedCounts.get(categoryId) || 0) + count)
		}
	}
	const actual = await getCategoryVelocity(new Date(now.getTime() - 72 * 60 * 60 * 1000))
	const actualById = new Map(actual.map((category) => [category.id, category]))
	assert.equal(actualById.has(inactive._id), false)
	assert.equal(actualById.get(shared._id)?.recentViewCount, expectedCounts.get(shared._id))
	assert.equal(actualById.get(second._id)?.recentViewCount, expectedCounts.get(second._id))
	assert.equal(actualById.get(zero._id)?.recentViewCount, 0)
	assert.equal(actualById.get(shared._id)?.isSticky, true)
	console.log('Phase 7 category velocity reference comparison passed (shared video categories, 72-hour cutoff, inactive/zero categories).')
} finally {
	await fixtures.cleanup()
	await closePool()
}
