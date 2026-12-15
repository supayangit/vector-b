// Admin video analytics controller (Phase 3 — Milestone 3).
//
// Aggregates the per-session Telemetry documents of a single video into
// admin-level metrics:
//   - overview: unique sessions, average watch time, average retention,
//     total buffering events, highest resolution observed,
//   - retention: percentage of sessions that reached each 10-second interval,
//     plus the drop-off from the previous interval,
//   - devices: desktop / mobile / tablet session counts,
//   - geography: coarse country-level session counts,
//   - QoE: buffering totals and the max resolution.
//
// The telemetry repository computes the grouped values in PostgreSQL; this
// controller formats those aggregates into the admin dashboard contract.
// Because a bucket is a MEMBERSHIP flag, each session contributes at most one
// count to each interval.


import {
	getVideoAnalytics as queryVideoAnalytics,
	TELEMETRY_RESOLUTION_LADDER as RESOLUTION_LADDER,
	TELEMETRY_HEARTBEAT_INTERVAL_SECONDS as HEARTBEAT_INTERVAL_SECONDS,
	TELEMETRY_MAX_TRACKED_DURATION_SECONDS as MAX_TRACKED_DURATION_SECONDS,
} from '../../repositories/telemetryRepository.js'

import { getVideoById } from '../../repositories/videoRepository.js'
import { isValidId } from '../../utils/id.js'

// Hard ceiling on the returned retention series (the 24h telemetry cap) so a
// very long video can never produce an enormous response payload.
const MAX_BUCKETS = Math.ceil(MAX_TRACKED_DURATION_SECONDS / HEARTBEAT_INTERVAL_SECONDS)

// How many countries the geography list may return.
const MAX_GEO_COUNTRIES = 10

const sendError = (res, error, message) => {
	res.status(500).json({
		success: false,
		message: error.message || message,
	})
}

const round1 = (value) => Math.round((Number(value) || 0) * 10) / 10

// Picks the highest resolution from the recorded set using the ordered ladder
// (a lexicographic max would be wrong: '1080p' < '720p').
const highestResolution = (values = []) => {
	let bestIndex = -1
	let best = null
	for (const value of values) {
		const index = RESOLUTION_LADDER.indexOf(value)
		if (index > bestIndex) {
			bestIndex = index
			best = value
		}
	}
	return best
}


/**
 * GET /api/admin/analytics/video/:id (admin only — verifyAdmin on the router)
 *
 * Returns the unified retention heatmap and global playback stats for a video.
 */
export const getVideoAnalytics = async (req, res) => {
	try {
		const { id } = req.params
		const idString = typeof id === 'string' ? id.trim() : ''
		if (!isValidId(idString)) {
			return res.status(400).json({
				success: false,
				message: 'A valid video id is required',
			})
		}

		// The admin UI labels the heatmap with the video's title and uses the
		// duration to size the x-axis — a missing video is a 404, not empty data.
		const video = await getVideoById(idString)
		if (!video) {
			return res.status(404).json({
				success: false,
				message: 'Video not found',
			})
		}

		const analytics = await queryVideoAnalytics(idString)

		const uniqueSessions = analytics.uniqueSessions
		const averageWatchTime = analytics.averageWatchTime
		const totalBufferingEvents = analytics.totalBufferingEvents
		const maxResolution = highestResolution(analytics.resolutionsReached)

		// Device breakdown (only the three enum values are counted).
		const devices = { desktop: 0, mobile: 0, tablet: 0 }
		for (const device of Object.keys(analytics.devices ?? {})) {
			if (devices[device] !== undefined) devices[device] = analytics.devices[device]
		}

		const geography = analytics.countries
			.filter((entry) => typeof entry.country === 'string' && entry.country)
			.sort((a, b) => b.viewers - a.viewers || a.country.localeCompare(b.country))
			.slice(0, MAX_GEO_COUNTRIES)

		// Sessions per interval (a bucket value is a membership flag, so the
		// number of sessions that reached each interval is an exact sum).
		const sessionsByBucket = new Map()
		let highestObservedBucket = -1
		for (const entry of analytics.buckets ?? []) {
			if (entry._id < 0) continue
			sessionsByBucket.set(entry._id, entry.sessions)
			if (entry._id > highestObservedBucket) highestObservedBucket = entry._id
		}

		const durationSeconds = Number(video.duration)
		const durationBuckets =
			Number.isFinite(durationSeconds) && durationSeconds > 0
				? Math.ceil(durationSeconds / HEARTBEAT_INTERVAL_SECONDS)
				: 0

		// Dense, capped series for charting: index n covers [n*10s, (n+1)*10s).
		// Sized to the video duration or the furthest reached interval, whichever
		// is larger, but never beyond the 24h telemetry cap.
		const seriesLength = Math.min(
			Math.max(durationBuckets, highestObservedBucket + 1),
			MAX_BUCKETS
		)

		const points = []
		let previousRetention = null
		for (let index = 0; index < seriesLength; index += 1) {
			const viewerCount = sessionsByBucket.get(index) || 0
			const retentionPercentage = uniqueSessions > 0 ? round1((viewerCount / uniqueSessions) * 100) : 0
			const dropOffPercentage =
				previousRetention == null ? 0 : round1(previousRetention - retentionPercentage)
			points.push({
				timestamp: index * HEARTBEAT_INTERVAL_SECONDS,
				viewerCount,
				retentionPercentage,
				dropOffPercentage,
			})
			previousRetention = retentionPercentage
		}

		// Average retention over the intervals any session actually reached —
		// the meaningful "how far does the average viewer get" figure.
		let averageRetention = 0
		if (uniqueSessions > 0 && highestObservedBucket >= 0) {
			const reached = Math.min(highestObservedBucket + 1, points.length)
			let sum = 0
			for (let index = 0; index < reached; index += 1) sum += points[index].retentionPercentage
			averageRetention = reached > 0 ? round1(sum / reached) : 0
		}

		const bufferingEventsPerSession =
			uniqueSessions > 0 ? round1(totalBufferingEvents / uniqueSessions) : 0

		return res.status(200).json({
			success: true,
			message: 'Video analytics fetched successfully',
			data: {
				video: {
					id: idString,
					title: video.title,
					durationSeconds: durationSeconds || 0,
				},
				overview: {
					uniqueSessions,
					averageWatchTime,
					averageRetention,
					totalBufferingEvents,
					maxResolution,
				},
				retention: {
					intervalSeconds: HEARTBEAT_INTERVAL_SECONDS,
					points,
				},
				devices,
				geography,
				qoe: {
					totalBufferingEvents,
					bufferingEventsPerSession,
					maxResolution,
				},
			},
		})
	} catch (error) {
		return sendError(res, error, 'Server error while fetching video analytics')
	}
}

export default { getVideoAnalytics }
