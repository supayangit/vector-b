import express from 'express';
import { getComments, addComment, removeComment, like, unlike } from '../controllers/commentController.js';
import { requireAuth } from '../middlewares/authMiddleware.js';

const router = express.Router({ mergeParams: true });

// Comment routes
// GET /api/videos/:videoId/comments
// POST /api/videos/:videoId/comments
router.get('/', getComments);
router.post('/', requireAuth, addComment);
router.delete('/:id', requireAuth, removeComment);
router.post('/:id/like', requireAuth, like);
router.patch('/:id/like', requireAuth, unlike);

export default router;
