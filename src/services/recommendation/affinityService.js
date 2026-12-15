// User affinity profile (Milestone 2 — Phase 3).
//
// Builds the behavioral profile the scoring layer consumes:
//
//   WatchHistory (recent entries) ──► engagement per watch
//        progress / duration / completed / watchedAt
//                                          │
//   watched Videos (public, batched $in)   │ recency decay on watchedAt
//        categoryIds / tagIds ◄────────────┘
//                                          ▼
//   categoryAffinity / tagAffinity maps  (sum of engagement × decay weights)
//
// ANTI-DOUBLE-COUNTING CONTRACT (important):
// Watch ratio, completion and watchedAt recency enter the recommendation
// pipeline EXACTLY ONCE — here, as the per-watch weight of the affinity
// maps. Phase 2 only used these fields as a binary "meaningful watch" gate
// and outputs unweighted, frequency-ranked interest IDs; the graded signals
// themselves are consumed by THIS module. Consequently the scoring layer has
// NO separate additive watch-behavior term — doing so would reward the same
// watches twice. The score breakdown instead exposes the engagement evidence
// behind each candidate's affinity for auditability.
//
// Pure functions are separated from the (batched, bounded) PostgreSQL loader so
// scoring math is deterministic and unit-testable without a database.

import { listWatchHistory } from '../../repositories/watchHistoryRepository.js'
import { listVideosByIds } from '../../repositories/videoRepository.js'
import { isValidId } from '../../utils/id.js'
import { PUBLIC_VIDEO_STATUSES } from './candidateService.js'
import { scoringConfig } from './scoringConfig.js'

// Fallback engagement scale when a watch entry has no usable duration: a
// user who watched this many seconds of a video of unknown length is treated
// as fully engaged (mirrors candidateService.js's approach of falling back to
// absolute progress when duration is missing).
const FALLBACK_FULL_PROGRESS_SECONDS = 60

const clamp01 = (value) => Math.min(1, Math.max(0, value))

const toFiniteNumber = (value) => {
	const n = Number(value)
	return Number.isFinite(n) ? n : 0
}

/**
 * Graded engagement of ONE watch entry, in [0, 1]:
 *   - completed watches are always full engagement (1.0), even when the
 *     stored progress/duration pair is inconsistent;
 *   - otherwise watchRatio = progress / duration, clamped so invalid
 *     progress (negative, > duration) can never exceed the [0,1] band;
 *   - missing/zero duration falls back to absolute progress, with
 *     FALLBACK_FULL_PROGRESS_SECONDS counting as full engagement.
 */
export const computeEngagement = ({ progress, duration, completed }) => {
	if (completed === true) return 1
	const p = Math.max(0, toFiniteNumber(progress))
	const d = toFiniteNumber(duration)
	if (d > 0) return clamp01(p / d)
	return clamp01(p / FALLBACK_FULL_PROGRESS_SECONDS)
}

/**
 * Exponential recency decay for a past timestamp:
 *   decay = 0.5^(ageDays / halfLifeDays)
 * A watch exactly halfLifeDays old counts half as much as one made now.
 * Future timestamps (clock skew) decay to 1; invalid dates to 0.
 */
export const recencyDecay = (timestamp, { now, halfLifeDays }) => {
	if (!(timestamp instanceof Date) || Number.isNaN(timestamp.getTime())) return 0
	const ageDays = Math.max(0, (now.getTime() - timestamp.getTime()) / 86400000)
	return Math.pow(0.5, ageDays / halfLifeDays)
}

/**
 * The empty profile used for guests and cold-start users. Contains no
 * database-derived data and never touches the database.
 */
export const emptyAffinityProfile = () =>
	Object.freeze({
		categories: new Map(),
		tags: new Map(),
		watchedVideoIds: [],
		watchCount: 0,
		engagementSum: 0,
		hasSignal: false,
	})

const bumpAffinity = (map, key, { weight, engagement }) => {
	const existing = map.get(key)
	if (existing) {
		existing.weight += weight
		existing.watches += 1
		existing.maxEngagement = Math.max(existing.maxEngagement, engagement)
	} else {
		map.set(key, { weight, watches: 1, maxEngagement: engagement })
	}
}

/**
 * Pure core: turns watch entries + their (public) video docs into weighted
 * affinity maps. Deterministic — same inputs, same profile.
 *
 * @param {Array<{videoId, progress, duration, completed, watchedAt}>} watchEntries
 * @param {Array<{_id, categoryIds, tagIds}>} watchedVideos - public videos only
 * @param {Date} now
 * @param {{halfLifeDays: number}} affinityConfig
 * @returns {Readonly<object>} profile with categories/tags Maps keyed by
 *   string id → { weight, watches, maxEngagement }
 */
export const buildAffinityProfile = (watchEntries, watchedVideos, now, affinityConfig) => {
	if (!Array.isArray(watchEntries) || watchEntries.length === 0) return emptyAffinityProfile()

	const videoById = new Map((watchedVideos || []).map((video) => [String(video._id), video]))

	const categories = new Map()
	const tags = new Map()
	const watchedVideoIds = []
	let engagementSum = 0
	let weightedWatches = 0

	for (const entry of watchEntries) {
		const videoId = String(entry.videoId)
		watchedVideoIds.push(videoId)
		const video = videoById.get(videoId)
		// Watched videos that are not public (draft/processing/failed/deleted)
		// never define interests — same public-only rule as Phase 2.
		if (!video) continue

		const engagement = computeEngagement(entry)
		const decay = recencyDecay(entry.watchedAt instanceof Date ? entry.watchedAt : new Date(entry.watchedAt), {
			now,
			halfLifeDays: affinityConfig.halfLifeDays,
		})
		const weight = engagement * decay
		engagementSum += engagement
		weightedWatches += 1

		for (const categoryId of video.categoryIds || []) {
			bumpAffinity(categories, String(categoryId?._id || categoryId), { weight, engagement })
		}
		for (const tagId of video.tagIds || []) {
			bumpAffinity(tags, String(tagId?._id || tagId), { weight, engagement })
		}
	}

	return Object.freeze({
		categories,
		tags,
		watchedVideoIds,
		watchCount: watchedVideoIds.length,
		engagementSum,
		// Average engagement across watches that could be attributed to a
		// public video (the profile's overall engagement strength, 0..1).
		avgEngagement: weightedWatches > 0 ? clamp01(engagementSum / weightedWatches) : 0,
		hasSignal: categories.size > 0 || tags.size > 0,
	})
}

/**
 * Normalizes an affinity map to 0..1 by dividing each weight by the map's
 * maximum weight (relative normalization — no absolute thresholds). The top
 * affinity maps to 1, everything else scales proportionally.
 *
 * @returns {Map<string, number>} id → normalized affinity (0..1)
 */
export const normalizeAffinityMap = (affinityMap) => {
	let maxWeight = 0
	for (const entry of affinityMap.values()) {
		maxWeight = Math.max(maxWeight, entry.weight)
	}
	const normalized = new Map()
	if (maxWeight <= 0) return normalized
	for (const [id, entry] of affinityMap.entries()) {
		normalized.set(id, clamp01(entry.weight / maxWeight))
	}
	return normalized
}

/**
 * Loads the user's affinity profile from PostgreSQL (two bounded, batched
 * queries — never per-candidate). Guest / invalid id → empty profile with
 * zero database access.
 *
 * @param {string|null} userId
 * @param {object} [options] - { now, config } injection for tests
 */
export const getUserAffinityProfile = async (userId, { now = new Date(), config = scoringConfig } = {}) => {
	const id =
		userId === null || userId === undefined || userId === ''
			? null
			: isValidId(String(userId))
				? String(userId)
				: null
	if (!id) return emptyAffinityProfile()

	const entries = await listWatchHistory({ userId: id, limit: config.affinity.maxWatched, order: 'recent' })
	if (entries.length === 0) return emptyAffinityProfile()

	const videoIds = [...new Set(entries.map((entry) => String(entry.videoId)))]
	const watchedVideos = await listVideosByIds(videoIds, { publishedOnly: true })

	return buildAffinityProfile(entries, watchedVideos, now, config.affinity)
}

const affinityService = {
	computeEngagement,
	recencyDecay,
	emptyAffinityProfile,
	buildAffinityProfile,
	normalizeAffinityMap,
	getUserAffinityProfile,
}

export default affinityService

