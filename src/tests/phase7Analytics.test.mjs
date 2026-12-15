import assert from 'node:assert/strict'
import { closePool } from '../config/pg.js'
import { getVideoAnalytics, upsertTelemetryHeartbeat } from '../repositories/telemetryRepository.js'
import { createPgFixtures } from './helpers/pgFixtures.mjs'

const fixtures = createPgFixtures('phase7-analytics')
try {
	const user = await fixtures.user()
	const video = await fixtures.video(user._id, { duration: 40 })
	const sessions = [
		{ token: 's1', device: 'desktop', country: 'US', watch: [10, 20], buffers: 2, resolution: '720p' },
		{ token: 's2', device: 'mobile', country: 'US', watch: [10], buffers: 1, resolution: '1080p' },
		{ token: 's3', device: 'tablet', country: null, watch: [20], buffers: 0, resolution: '480p' },
	]
	for (const session of sessions) {
		const sessionToken = `${fixtures.prefix}-${session.token}`
		fixtures.ids.sessionTokens.add(sessionToken)
		for (const currentTime of session.watch) {
			await upsertTelemetryHeartbeat({
				videoId: video._id,
				sessionToken,
				currentTime,
				elapsed: 10,
				bufferingEvents: currentTime === 10 ? session.buffers : 0,
				deviceType: session.device,
				geo: session.country ? { country: session.country } : null,
				resolution: session.resolution,
			})
		}
	}

	// Reference of the prior Mongo pipeline: each document represented one
	// video/session, counters were averaged/summed, and heatmap entries counted
	// session membership rather than heartbeat frequency.
	const expected = {
		uniqueSessions: sessions.length,
		averageWatchTime: 13.3,
		totalBufferingEvents: 3,
		devices: { desktop: 1, mobile: 1, tablet: 1 },
		countries: [{ country: 'US', viewers: 2 }],
		buckets: [{ _id: 1, sessions: 2 }, { _id: 2, sessions: 2 }],
		resolutionsReached: ['720p', '1080p', '480p'],
	}
	const actual = await getVideoAnalytics(video._id)
	assert.deepEqual(actual, expected)
	const emptyVideo = await fixtures.video(user._id, { duration: 0 })
	assert.deepEqual(await getVideoAnalytics(emptyVideo._id), {
		uniqueSessions: 0,
		averageWatchTime: 0,
		totalBufferingEvents: 0,
		devices: {},
		countries: [],
		buckets: [],
		resolutionsReached: [],
	})
	console.log('Phase 7 telemetry analytics reference comparison passed (3 sessions, heatmap, empty result).')
} finally {
	await fixtures.cleanup()
	await closePool()
}
