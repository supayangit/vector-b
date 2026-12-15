import express from 'express'
import { requireAuth } from '../middlewares/authMiddleware.js'
import {
  createCheckoutSession,
  createPortalSession,
  getEntitlement,
  handleStripeWebhook,
  verifyCheckoutSession,
} from '../controllers/billingController.js'

// Billing routes (Phase 3 — Milestone 4).
//
// The webhook is PUBLIC but secured by Stripe's signature header; it must
// receive the RAW request body. app.js parses /api/billing/webhook with
// express.raw() BEFORE the global express.json() (same early-parse pattern
// as the Better Auth handler) — the explicit express.raw() below is a no-op
// safety net there (body-parser skips when the body is already parsed) and a
// real parser if this router is ever mounted on an app without the
// app-level rule.
const router = express.Router()

// POST /api/billing/webhook — public (Stripe signature verified in-handler)
router.post(
  '/webhook',
  express.raw({ type: 'application/json', limit: '1mb' }),
  handleStripeWebhook
)

// POST /api/billing/checkout — auth required (creates a Checkout session)
router.post('/checkout', requireAuth, createCheckoutSession)

// POST /api/billing/portal — auth required (creates a Customer Portal session)
router.post('/portal', requireAuth, createPortalSession)

// GET /api/billing/entitlement — auth required (safe subscription state read)
router.get('/entitlement', requireAuth, getEntitlement)

// GET /api/billing/verify-session?session_id=cs_... — auth required.
// Post-checkout verification + reconciliation for the success page: the
// backend re-reads the Checkout Session from Stripe, proves the caller owns
// it, and — when Stripe confirms payment — runs the SAME idempotent
// subscription sync the webhook runs. The webhook stays authoritative; this
// only converges state when the redirect beat the webhook (or, locally, when
// no webhook can arrive at all).
router.get('/verify-session', requireAuth, verifyCheckoutSession)

export default router
