// Category routes will be defined here
// GET /api/categories
// POST /api/categories
// GET /api/categories/:id
// PUT /api/categories/:id

// src/routes/categoryRoutes.js
import express from 'express';
import { getCategories, getSingleCategory, getCategoryVideosBySlug } from '../controllers/categoryController.js';

const router = express.Router();

router.get('/', getCategories);
// Must come before /:id route to match first
router.get('/:slug/videos', getCategoryVideosBySlug);
router.get('/:id', getSingleCategory);

export default router;