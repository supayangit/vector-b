import express from 'express';
import { requireAuth } from '../middlewares/authMiddleware.js';
import {
  listWatchHistory,
  getUserWatchHistory,
  upsertWatchEntry,
} from '../controllers/watchHistoryController.js';

const router = express.Router();

// GET /api/watch-history
router.get('/', requireAuth, listWatchHistory);

// GET /api/watch-history/user/:userId
router.get('/user/:userId', requireAuth, getUserWatchHistory);

// POST /api/watch-history
router.post('/', requireAuth, upsertWatchEntry);

export default router;
