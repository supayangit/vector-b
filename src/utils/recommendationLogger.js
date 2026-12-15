// src/utils/recommendationLogger.js
// Recommendation observability (Milestone 2 — diagnostics ONLY).
//
// Structured, fail-safe logging for the recommendation serving path. Format
// follows the project's tagged-console convention ([REC-CACHE], [CORS],
// [UPLOAD]): one concise key=value line per request, emitted once at request
// completion (plus one line on failure), e.g.
//
//   [RECOMMENDATION] request=rec-a1b2c3d4 surface=home auth=authenticated cache=HIT results=48 duration=42ms
//
// Safeguards:
//   - never throws: a logging failure can never break a recommendation request
//   - logs NO tokens, cookies, emails, user ids or payloads — auth is reduced
//     to guest|authenticated and correlation uses an opaque rec-* id
//   - client-supplied ids (frontend ?reqId=) are accepted only when trivially
//     safe: [A-Za-z0-9-]{1,64}; anything else falls back to a server id
import crypto from 'node:crypto'

const REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/

export const newRecommendationRequestId = () =>
	`rec-${crypto.randomBytes(4).toString('hex')}`

export const resolveRecommendationRequestId = (value) => {
	if (typeof value === 'string' && REQUEST_ID_PATTERN.test(value)) {
		return value
	}
	return newRecommendationRequestId()
}

export const logRecommendationRequest = (fields = {}) => {
	try {
		const parts = ['[RECOMMENDATION]']
		for (const [key, value] of Object.entries(fields)) {
			if (value === undefined || value === null || value === '') continue
			parts.push(`${key}=${value}`)
		}
		console.log(parts.join(' '))
	} catch {
		// Observability must never break a recommendation request.
	}
}

export default {
	newRecommendationRequestId,
	resolveRecommendationRequestId,
	logRecommendationRequest,
}
