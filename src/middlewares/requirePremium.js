// Premium authorization middleware (Phase 3 — Milestone 4 upgrade).
//
// Server-side gate for premium-only endpoints. NEVER trusts frontend state:
// it resolves the entitlement through services/billing/entitlementService.js
// (PostgreSQL projection), which is the same source the HLS token endpoint uses.
//
// Usage: router.post('/x', requireAuth, requirePremium, handler)
// requireAuth MUST run first (it attaches req.user from the Better Auth
// session); this middleware fails closed on any lookup error.

import { getUserEntitlement } from '../services/billing/entitlementService.js'

export const requirePremium = async (req, res, next) => {
  try {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized: Please sign in to access this resource.',
      })
    }

    const userId = String(req.user?.id || req.user?._id || '')
    // Role is passed so the admin authorization bypass applies here too —
    // Premium ACCESS enforcement must treat admins as Premium even without a
    // Stripe subscription. The entitlement service remains the only authority.
    const entitlement = await getUserEntitlement(userId, { role: req.user?.role })

    if (!entitlement?.premium) {
      console.log(
        `[BILLING] entitlement_denied userId=${userId} status=${entitlement?.status ?? 'none'} path=${req.path}`
      )
      return res.status(403).json({
        success: false,
        error: 'PREMIUM_REQUIRED',
        message: 'This resource requires a Premium subscription.',
      })
    }

    // Downstream handlers may reuse the resolved entitlement (no second query).
    req.entitlement = entitlement
    return next()
  } catch (error) {
    // Fail closed — an entitlement lookup failure must never unlock content.
    console.error(`[BILLING] entitlement lookup failed: ${error?.message}`)
    return res.status(500).json({
      success: false,
      error: 'ENTITLEMENT_LOOKUP_FAILED',
      message: 'Could not verify subscription access. Please try again.',
    })
  }
}

export default requirePremium
