import express from "express";

import {
    getVideos,
    getSingleVideo,
    getFeaturedVideos,
    incrementVideoView,
    getVideoHlsToken
} from "../controllers/videoController.js";

import { getRelatedVideos } from "../controllers/relatedVideoController.js";

import { requireAuth } from "../middlewares/authMiddleware.js";

import commentRoutes from "./commentRoutes.js";


const router = express.Router();


// GET /api/videos
router.get(
    "/",
    getVideos
);


// GET /api/videos/featured
router.get(
    "/featured",
    getFeaturedVideos
);


// GET /api/videos/:id/related
router.get(
    "/:id/related",
    getRelatedVideos
);


// GET /api/videos/:videoId/comments
// POST /api/videos/:videoId/comments
router.use(
    "/:videoId/comments",
    commentRoutes
);

// POST /api/videos/:id/view
router.post(
    "/:id/view",
    incrementVideoView
);

// GET /api/videos/:id/token — Phase 3 Milestone 4 Part 2: issues the
// short-lived HLS access token (auth + premium tier check; Free users of a
// premium video get 403 PREMIUM_REQUIRED for the paywall overlay).
router.get(
    "/:id/token",
    requireAuth,
    getVideoHlsToken
);

// GET /api/videos/:Id
router.get(
    "/:id",
    getSingleVideo
);


export default router;