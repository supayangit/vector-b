import express from 'express'
import { getLead, getQuote, getQuoteById, getQuoteInteractions, getQuoteLibraryItems, getQuotes, recordQuoteReadEvent, recordQuoteShareEvent, setQuoteLikeState, setQuoteSaveState } from '../controllers/quoteController.js'
import { requireAuth } from '../middlewares/authMiddleware.js'
import optionalAuth from '../middlewares/optionalAuthMiddleware.js'
import { quoteLikeLimiter, quoteReadLimiter, quoteShareLimiter } from '../middlewares/rateLimiter.js'
import { downloadSocialCard } from '../controllers/quoteSocialCardDownloadController.js'

const router = express.Router()

router.get('/', getQuotes)
router.get('/lead', getLead)
router.get('/library', requireAuth, getQuoteLibraryItems)
router.get('/id/:id', getQuoteById)
router.get('/:id/social-cards/:assetId/download', downloadSocialCard)
router.post('/:id/read', quoteReadLimiter, recordQuoteReadEvent)
router.post('/:id/share', quoteShareLimiter, recordQuoteShareEvent)
router.get('/:id/interactions', optionalAuth, getQuoteInteractions)
router.put('/:id/like', quoteLikeLimiter, optionalAuth, setQuoteLikeState)
router.put('/:id/save', requireAuth, setQuoteSaveState)
router.get('/:slug', getQuote)

export default router
