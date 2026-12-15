// Video Controller
// - getVideos (feed, category, search, pagination)
// - getFeaturedVideos
// - getSingleVideo


import {
    getPaginationParams,
    getPaginationMetadata
} from "../utils/pagination.js";

import { getAuth } from "../config/betterAuth.js";
import { fromNodeHeaders } from "better-auth/node";

import { getPublishedVideoPremiumById } from '../repositories/videoRepository.js'
import { isValidId } from '../utils/id.js'
import {
    generateHlsToken,
    isHlsTokenConfigured,
} from "../services/billing/tokenService.js";
import { getUserEntitlement } from "../services/billing/entitlementService.js";

import {
    getPaginatedVideos,
    getVideoById,
    getFeaturedVideos as fetchFeaturedVideos,
    getVideoByIdDetailed
} from "../services/video/videoService.js";

import {
    getInteractionState
} from "../services/videoInteractionService.js";

export const getVideos = async (req, res) => {

    try {

        const {
            page,
            limit,
            skip
        } = getPaginationParams(req.query);


        const {
            feed="home",
            category,
            search,
            sort = 'relevance',
            duration = 'all'
        } = req.query;


        const {
            videos,
            totalItems
        } = await getPaginatedVideos({
            feed,
            page,
            limit,
            skip,
            category,
            search,
            sort,
            duration
        });


        const pagination =
            getPaginationMetadata(
                page,
                limit,
                totalItems
            );


        res.status(200).json({

            success: true,

            message:
                "Videos fetched successfully",

            data: videos,

            pagination

        });


    }
    catch (error) {

        res.status(500).json({

            success: false,

            error: "SERVER_ERROR",

            message: error.message

        });

    }

};

export const getFeaturedVideos = async (req, res) => {

    try {

        const limit = Number(req.query.limit || 5);
        const videos = await fetchFeaturedVideos({ limit });

        res.status(200).json({

            success: true,

            data: videos,
            count: videos.length
        });

    }
    catch (error) {

        res.status(500).json({

            success: false,

            error: "SERVER_ERROR",

            message: error.message

        });

    }

};

export const getSingleVideo = async (req, res) => {
    try {

        let userId = req.user?.id || req.user?._id || null;

        if (!userId) {
            try {
                const session = await getAuth().api.getSession({
                    headers: fromNodeHeaders(req.headers),
                });
                userId = session?.user?.id || session?.user?._id || null;
            } catch (sessionError) {
                // Ignore session errors for public access.
                userId = null;
            }
        }

        const interactionState =
            await getInteractionState(
                req.params.id,
                userId
            );

        const video = await getVideoByIdDetailed(
            req.params.id,
            {
                reaction: interactionState.reaction,
                saved: interactionState.saved,
                reported: interactionState.reported,
                commented: interactionState.commented,
            }
        );

        if (!video) {

            return res.status(404).json({
                success: false,
                error: "VIDEO_NOT_FOUND",
                message: "Video not found"
            });

        }

        return res.status(200).json({

            success: true,

            message:
                "Video fetched successfully",

            data: video

        });

    }
    catch (error) {

        console.error(
            "Get single video error:",
            error
        );

        return res.status(500).json({

            success: false,

            error: "SERVER_ERROR",

            message:
                "Failed to fetch video"

        });

    }
};

export const incrementVideoView = async (req, res) => {
    try {
        const { id } = req.params;

        const { incrementVideoViews } = await import('../services/video/videoService.js');

        const updated = await incrementVideoViews(id);

        if (updated === null) {
            return res.status(404).json({
                success: false,
                error: 'VIDEO_NOT_FOUND',
                message: 'Video not found or not published',
            });
        }

        return res.status(200).json({
            success: true,
            message: 'View recorded',
            data: { views: updated },
        });
    } catch (error) {
        console.error('Increment view error:', error);
        return res.status(500).json({
            success: false,
            error: 'SERVER_ERROR',
            message: 'Failed to record view',
        });
    }
};

/**
 * GET /api/videos/:id/token (auth required) — Phase 3 Milestone 4, Part 2.
 *
 * Issues the short-lived HLS access token the player appends to every premium
 * stream request. Paywall rule: a premium video is only tokenized for users
 * whose billing.tier is 'premium' — Free users get 403 and the player renders
 * the paywall overlay instead of initializing HLS. Non-premium videos are
 * tokenized for everyone (the stream guard passes them through anyway), so
 * the player can use one uniform code path.
 */
export const getVideoHlsToken = async (req, res) => {
    try {
        const { id } = req.params;

        if (!id || !isValidId(id)) {
            return res.status(400).json({
                success: false,
                error: "INVALID_ID",
                message: "A valid video id is required",
            });
        }

        const video = await getPublishedVideoPremiumById(id);
        if (!video) {
            return res.status(404).json({
                success: false,
                error: "VIDEO_NOT_FOUND",
                message: "Video not found",
            });
        }

        const userId = String(req.user?.id || req.user?._id || "");
        if (!userId || !isValidId(userId)) {
            return res.status(401).json({
                success: false,
                error: "UNAUTHORIZED",
                message: "Authentication required.",
            });
        }

        if (video.isPremium) {
            // Server-authoritative premium check — ALWAYS through the
            // entitlement service (Subscription projection, legacy User.billing
            // fallback). The client's tier hint is never trusted. The caller's
            // role is passed so the admin authorization bypass applies to
            // premium video access as well.
            const entitlement = await getUserEntitlement(userId, { role: req.user?.role });
            if (!entitlement?.premium) {
                console.log(
                    `[BILLING] entitlement_denied userId=${userId} status=${entitlement?.status ?? 'none'} video=${id}`
                );
                return res.status(403).json({
                    success: false,
                    error: "PREMIUM_REQUIRED",
                    message: "This video requires a Premium subscription.",
                });
            }
        }

        if (!isHlsTokenConfigured()) {
            return res.status(503).json({
                success: false,
                error: "HLS_NOT_CONFIGURED",
                message: "HLS streaming is not configured on this server (HLS_SECRET missing).",
            });
        }

        const { token, expiresIn, expiresInSeconds } = generateHlsToken(userId, id);

        return res.status(200).json({
            success: true,
            message: "HLS token issued",
            data: { token, expiresIn, expiresInSeconds },
        });
    } catch (error) {
        if (error?.statusCode) {
            return res.status(error.statusCode).json({
                success: false,
                error: "HLS_ERROR",
                message: error.message,
            });
        }
        console.error("HLS token error:", error);
        return res.status(500).json({
            success: false,
            error: "SERVER_ERROR",
            message: "Failed to issue HLS token",
        });
    }
};
