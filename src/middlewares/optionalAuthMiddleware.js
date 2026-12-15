// Optional ("soft") authentication for the recommendation serving endpoints
// (Milestone 2 — Phase 4).
//
// requireAuth rejects guests — correct for protected routes, wrong for
// recommendations where guests must receive the cold-start/generic feed.
// This middleware resolves the SAME Better Auth session (no second auth
// system, no weakened requireAuth) and attaches req.user when a valid session
// exists; otherwise the request continues as a guest. It NEVER rejects.
//
// Scope: recommendation serving only. All existing protected routes keep
// their exact requireAuth behavior.

import { fromNodeHeaders } from 'better-auth/node'
import { getAuth } from '../config/betterAuth.js'

const optionalAuth = async (req, res, next) => {
	try {
		const session = await getAuth().api.getSession({ headers: fromNodeHeaders(req.headers) })
		if (session?.user) {
			req.user = session.user
		}
	} catch {
		// Session resolution must never break a recommendation request —
		// unresolvable sessions simply take the guest path.
	}
	next()
}

export { optionalAuth }
export default optionalAuth
