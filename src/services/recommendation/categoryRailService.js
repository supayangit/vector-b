import { listCategories, listCategoriesByIds } from '../../repositories/categoryRepository.js'
import { isValidId } from '../../utils/id.js'
import {
	buildUserFeedKey,
	getGuestCategoryRail,
	getJSONWithStatus,
	setJSON,
	RECOMMENDATION_CACHE_VERSION,
	FEED_SURFACES,
} from './recommendationCache.js'
import { getUserAffinityProfile } from './affinityService.js'

// Homepage category rail (personalization — the rail surface).
//
// Serves up to 18 ACTIVE categories for the homepage rail:
//   authenticated → ordered by the EXISTING categoryAffinity signal
//                   (recent-interest primary: engagement × recency decay,
//                   computed by affinityService — reused, never re-modeled),
//                   remaining slots filled with deterministic fallback
//                   (usageCount desc → slug asc);
//   guest / no affinity → the same deterministic fallback ordering, never
//                   pretending to be personalized.
//
// Mirrors recommendationServingService.js deliberately:
//   - ONE bounded category query per request (no N+1, no per-category lookups);
//   - Option-A cache payload (ranked category IDs only, versioned);
//   - HIT hydrates against CURRENT active categories so a cached rail can
//     never surface a category that was deactivated/deleted;
//   - guests bypass the user-keyed cache entirely (same rationale as the
//     video feed) — guest ordering is deterministic and cheap;
//   - every cache helper is failure-tolerant → Redis outages degrade to
//     cache=MISS + fresh PostgreSQL computation (fail-open).

export const DEFAULT_CATEGORY_RAIL_LIMIT = 18
export const MAX_CATEGORY_RAIL_LIMIT = 18

const toCategoryId = (category) => String(category?._id || category?.id || '')

const isActiveCategory = (category) => category?.isActive !== false

// Normalized rail shape — identical to categoryService.getAllCategories so the
// frontend (CategoryBar keys on `category.id`) needs no changes.
const toRailCategory = (category) => ({
	id: String(category._id || category.id),
	name: category.name,
	slug: category.slug,
	thumbnail: category.thumbnailUrl || '',
	tagIds: Array.isArray(category.tagIds) ? category.tagIds.map((tagId) => String(tagId?._id || tagId)) : [],
	usageCount: category.usageCount ?? 0,
	isActive: category.isActive !== false,
	createdAt: category.createdAt,
	updatedAt: category.updatedAt,
})

/**
 * Pure ranking: orders active categories for the rail.
 *
 *   1. categories present in the affinity map → affinity weight DESC
 *      (recency + engagement already baked into the weight by
 *      affinityService.buildAffinityProfile — recent interests are primary);
 *   2. deterministic tie-break: usageCount DESC, then slug ASC;
 *   3. categories without affinity fill the remaining slots in the same
 *      fallback order (never ahead of a strong personalized affinity);
 *   4. capped at `limit`.
 *
 * ID normalization: affinity keys are strings (see
 * affinityService.bumpAffinity) and category docs are compared through
 * String(_id) — IDs are never compared by reference.
 *
 * @param {Array<object>} activeCategories - active category docs (lean)
 * @param {Map<string, {weight:number}>|null} categoryAffinity - id → affinity
 * @param {number} limit
 */
export const rankCategoriesForRail = (activeCategories, categoryAffinity, limit) => {
	const cap = Math.max(1, Math.min(Number(limit) || DEFAULT_CATEGORY_RAIL_LIMIT, MAX_CATEGORY_RAIL_LIMIT))
	const affinityMap = categoryAffinity instanceof Map ? categoryAffinity : null

	const ranked = []
	const fallback = []
	for (const category of activeCategories) {
		const id = toCategoryId(category)
		const affinityEntry = affinityMap ? affinityMap.get(id) : null
		const weight = affinityEntry ? Number(affinityEntry.weight) || 0 : 0
		const entry = { category, id, weight }
		if (weight > 0) {
			ranked.push(entry)
		} else {
			fallback.push(entry)
		}
	}

	// Affinity bucket: strongest recent interest first; deterministic
	// tie-breaks so identical affinity never yields unstable ordering.
	ranked.sort(
		(a, b) =>
			b.weight - a.weight ||
			(b.category.usageCount ?? 0) - (a.category.usageCount ?? 0) ||
			String(a.category.slug || '').localeCompare(String(b.category.slug || ''))
	)
	// Fallback bucket: global relevance first, fully deterministic.
	fallback.sort(
		(a, b) =>
			(b.category.usageCount ?? 0) - (a.category.usageCount ?? 0) ||
			String(a.category.slug || '').localeCompare(String(b.category.slug || ''))
	)

	return [...ranked, ...fallback]
		.slice(0, cap)
		.map((entry) => entry.category)
}

/**
 * Hydrates ranked category IDs against CURRENT active categories (staleness
 * protection: a cached rail can never surface a deactivated/deleted
 * category), preserving the cached order.
 */
const hydrateRankedCategories = async (categoryIds, limit) => {
	const validIds = categoryIds.filter(
		(id) => isValidId(id)
	)
	if (validIds.length === 0) return []
	const docs = await listCategoriesByIds(validIds, { activeOnly: true })
	const docById = new Map(docs.map((doc) => [toCategoryId(doc), doc]))
	return validIds
		.slice(0, limit)
		.map((id) => docById.get(id))
		.filter(Boolean)
}

const isRailPayload = (payload) =>
	Boolean(payload) &&
	payload.v === RECOMMENDATION_CACHE_VERSION &&
	Array.isArray(payload.categoryIds) &&
	payload.categoryIds.every((id) => typeof id === 'string')

/**
 * Serves the homepage category rail.
 *
 * @param {object} params
 * @param {string|null} params.userId - authenticated user id; null → guest
 * @param {number} [params.limit] - max categories (clamped to 18)
 * @returns {Promise<{categories: Array<object>, metadata: object}>}
 */
export const getCategoryRail = async ({ userId = null, limit = DEFAULT_CATEGORY_RAIL_LIMIT } = {}) => {
	const requested = Math.min(
		Math.max(1, Number(limit) || DEFAULT_CATEGORY_RAIL_LIMIT),
		MAX_CATEGORY_RAIL_LIMIT
	)

	const idString = userId && isValidId(String(userId)) ? String(userId) : null

	// Guest: HYBRID VELOCITY rail. The categoryVelocityWorker recomputes the
	// guest ordering every 30 minutes (sticky → 72h watch velocity → shuffled
	// exploration remainder) and stores it in Redis under a shared guest key —
	// an O(1) read serves it with the worker's exact ordering. On a cache miss
	// (worker down / Redis empty / fresh deploy) fall back to ONE sticky/
	// priority/usage-ordered DB query. Both paths exclude inactive categories
	// and are never personalized.
	if (!idString) {
		const guestRail = await getGuestCategoryRail()
		if (Array.isArray(guestRail) && guestRail.length > 0) {
			return {
				categories: guestRail.slice(0, requested),
				metadata: {
					requested,
					cacheState: 'HIT',
					isGuest: true,
					personalized: false,
					guestVelocity: true,
				},
			}
		}

		const fallbackDocs = await listCategories({ activeOnly: true, order: 'rail', limit: requested })

		return {
			categories: fallbackDocs.map(toRailCategory),
			metadata: {
				requested,
				cacheState: 'MISS',
				isGuest: true,
				personalized: false,
				guestVelocity: false,
			},
		}
	}

	// ONE bounded query for the active taxonomy — cache hits need it for
	// staleness-safe hydration + fallback fill; misses rank against it.
	const activeCategories = (await listCategories({ activeOnly: true, order: 'rail', limit: 500 })).filter(isActiveCategory)

	const cacheKey = buildUserFeedKey(idString, FEED_SURFACES.CATEGORIES)

	// HIT: hydrate cached ranked IDs against current active categories, then
	// top up with the deterministic fallback if the active set grew.
	const cached = await getJSONWithStatus(cacheKey)
	if (cached.status === 'HIT' && isRailPayload(cached.value)) {
		const hydrated = await hydrateRankedCategories(cached.value.categoryIds, requested)
		if (hydrated.length > 0) {
			const seen = new Set(hydrated.map(toCategoryId))
			const fill = rankCategoriesForRail(
				activeCategories.filter((category) => !seen.has(toCategoryId(category))),
				null,
				requested - hydrated.length
			)
			return {
				categories: [...hydrated, ...fill].slice(0, requested).map(toRailCategory),
				metadata: {
					requested,
					cacheState: 'HIT',
					isGuest: false,
					personalized: Boolean(cached.value.personalized),
				},
			}
		}
		// Empty/degenerated payload (e.g. every cached category was removed) →
		// treat as a miss and regenerate below.
	}

	// MISS: reuse the EXISTING affinity computation (two bounded, batched
	// queries inside affinityService) and rank the active taxonomy with it.
	const profile = await getUserAffinityProfile(idString)
	const personalized = Boolean(profile?.hasSignal)
	const ranked = rankCategoriesForRail(
		activeCategories,
		personalized ? profile.categories : null,
		requested
	).slice(0, requested)

	// Option-A payload: ranked IDs only (no documents, no user data). Write
	// failure never fails the response (setJSON is failure-tolerant).
	const writeOk = await setJSON(cacheKey, {
		v: RECOMMENDATION_CACHE_VERSION,
		categoryIds: ranked.map(toCategoryId),
		personalized,
		generatedAt: new Date().toISOString(),
	})

	return {
		categories: ranked.map(toRailCategory),
		metadata: {
			requested,
			cacheState: 'MISS',
			isGuest: false,
			personalized,
			redisDegraded: cached.status === 'UNAVAILABLE' || !writeOk,
		},
	}
}

const categoryRailService = {
	DEFAULT_CATEGORY_RAIL_LIMIT,
	MAX_CATEGORY_RAIL_LIMIT,
	rankCategoriesForRail,
	getCategoryRail,
}

export default categoryRailService
