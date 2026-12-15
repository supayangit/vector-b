import express from 'express';
import {
  listVideoInteractions,
  getUserVideoInteractions,
  addVideoInteraction
} from '../controllers/videoInteractionController.js';
import { requireAuth } from '../middlewares/authMiddleware.js';

const router = express.Router();

// GET /api/video-interactions
router.get('/', requireAuth, listVideoInteractions);

// GET /api/video-interactions/user/:userId
router.get('/user/:userId', requireAuth, getUserVideoInteractions);

// POST /api/video-interactions
router.post('/', requireAuth, addVideoInteraction);

export default router;
