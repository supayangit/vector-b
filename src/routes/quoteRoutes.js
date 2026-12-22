import express from 'express'
import { getLead, getQuote, getQuoteById, getQuotes } from '../controllers/quoteController.js'

const router = express.Router()

router.get('/', getQuotes)
router.get('/lead', getLead)
router.get('/id/:id', getQuoteById)
router.get('/:slug', getQuote)

export default router
