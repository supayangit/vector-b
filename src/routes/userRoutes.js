import express from 'express';
import { getSingleUser } from '../controllers/userController.js';
import { requireAuth } from '../middlewares/authMiddleware.js'
import { getMyProfile, getProfileById, getProfileLibrary, parseProfileAvatar, updateMyProfile } from '../controllers/profileController.js'

const router = express.Router();

// User routes
router.get('/profile/me', requireAuth, getMyProfile)
router.patch('/profile/me', requireAuth, parseProfileAvatar, updateMyProfile)
router.get('/profile/:id/library', requireAuth, getProfileLibrary)
router.get('/profile/:id', requireAuth, getProfileById)
// GET /api/users/:id
router.get('/:id', requireAuth, getSingleUser);

export default router;
