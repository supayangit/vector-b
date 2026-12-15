// Related Video Controller

import {
    getPaginationMetadata
} from "../utils/pagination.js";

import {
    getRelatedVideos as fetchRelatedVideos
} from "../services/video/relatedVideoService.js";

export const getRelatedVideos = async (req, res) => {

    try {

        const { id } = req.params;
        const page = Math.max(1, Number(req.query.page || 1));
        const limit = Math.min(20, Number(req.query.limit || 20)); // Max 20 per page

        const { videos, totalItems } = await fetchRelatedVideos(id, { page, limit });

        const pagination = getPaginationMetadata(page, limit, totalItems);

        res.status(200).json({
            success: true,
            message: "Related videos fetched successfully",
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
