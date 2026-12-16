import express from 'express'
import { getLead, getQuote, getQuotes } from '../controllers/quoteController.js'

const router = express.Router()

router.get('/', getQuotes)
router.get('/lead', getLead)
router.get('/:slug', getQuote)

export default router
