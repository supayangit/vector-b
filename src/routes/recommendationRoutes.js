import { Router } from 'express'
import optionalAuth from '../middlewares/optionalAuthMiddleware.js'
import { getRecommendations, getWatchNextRecommendations, getCategoryRailRecommendations, getNewsRecommendations, getNewsCategoryRailRecommendations } from '../controllers/recommendationController.js'

// Recommendation serving routes (Milestone 2 — Phase 4). Optional auth: a
// valid Better Auth session personalizes the feed; guests get the generic
// cold-start feed. No requireAuth here by design (spec §5/§6).
const router = Router()

// GET /api/recommendations?limit=20
router.get('/', optionalAuth, getRecommendations)

// GET /api/recommendations/watch-next?videoId=<id>&limit=15
router.get('/watch-next', optionalAuth, getWatchNextRecommendations)

// GET /api/recommendations/categories?limit=18 — homepage category rail
// (affinity-ranked for authenticated users, deterministic fallback for
// guests; active categories only, capped at 18).
router.get('/categories', optionalAuth, getCategoryRailRecommendations)

// GET /api/recommendations/news?page=1&limit=12 — news-specific engine.
router.get('/news', optionalAuth, getNewsRecommendations)
router.get('/news/categories', optionalAuth, getNewsCategoryRailRecommendations)

export default router
