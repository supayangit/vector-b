import express from 'express'
import { createNewsReport, getLead, getMyNewsReport, getQuote, getQuoteById, getQuoteInteractions, getQuoteLibraryItems, getQuotes, getRelatedQuotes, recordQuoteReadEvent, recordQuoteShareEvent, setQuoteLikeState, setQuoteSaveState } from '../controllers/quoteController.js'
import { requireAuth } from '../middlewares/authMiddleware.js'
import optionalAuth from '../middlewares/optionalAuthMiddleware.js'
import { newsReportLimiter, prepareQuoteInteractionIdentity, quoteLikeLimiter, quoteReadLimiter, quoteShareLimiter } from '../middlewares/rateLimiter.js'
import { downloadSocialCard } from '../controllers/quoteSocialCardDownloadController.js'

const router = express.Router()

router.get('/', getQuotes)
router.get('/lead', getLead)
router.get('/library', requireAuth, getQuoteLibraryItems)
router.get('/id/:id', getQuoteById)
router.get('/:id/related', getRelatedQuotes)
router.get('/:id/social-cards/:assetId/download', downloadSocialCard)
router.post('/:id/read', optionalAuth, prepareQuoteInteractionIdentity, quoteReadLimiter, recordQuoteReadEvent)
router.post('/:id/share', optionalAuth, prepareQuoteInteractionIdentity, quoteShareLimiter, recordQuoteShareEvent)
router.post('/:id/reports', newsReportLimiter, requireAuth, createNewsReport)
router.get('/:id/reports/me', optionalAuth, getMyNewsReport)
router.get('/:id/interactions', optionalAuth, getQuoteInteractions)
router.put('/:id/like', optionalAuth, prepareQuoteInteractionIdentity, quoteLikeLimiter, setQuoteLikeState)
router.put('/:id/save', requireAuth, setQuoteSaveState)
router.get('/:slug', getQuote)

export default router
