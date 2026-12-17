// Video Service
// - getPaginatedVideos
// - getVideoById
// - getFeaturedVideos

import { getPublicVideoById as getPgVideoById, listFeaturedVideos as listPgFeaturedVideos, incrementPublishedViewCount } from '../../repositories/videoRepository.js'
import { isValidId } from '../../utils/id.js'
import { getHomeFeedVideos } from "./homeFeedService.js";
import { getTrendingFeedVideos } from "./trendingFeedService.js";
import { getMostViewedFeedVideos } from "./mostViewedFeedService.js";
import { getNewFeedVideos } from "./newFeedService.js";
import { getSearchFeedVideos } from "./searchFeedService.js";

const PUBLIC_VIDEO_STATUSES = ['published'];

const withUploader = (video) => video ? ({ ...video, uploaderId: video.uploader || null }) : null

/**
 * Transform video document to API response schema (for list/feed)
 * Expects video to have populated category and uploader fields
 */
const getFirstGeneratedThumbnailUrl = (generatedThumbnails = []) => {
    if (!Array.isArray(generatedThumbnails)) return '';

    const first = generatedThumbnails.find(Boolean);
    if (!first) return '';

    if (typeof first === 'string') return first;
    if (typeof first === 'object') return first.url || first.src || first.image || first.thumbnailUrl || '';

    return '';
};

const normalizeVideoCategories = (video) => (Array.isArray(video.categoryIds) ? video.categoryIds : []).map((category) => ({
    id: String(category?._id || category),
    name: category?.name || '',
    slug: category?.slug || '',
}));

export const transformVideoToSchema = (video) => {
    const categories = normalizeVideoCategories(video)
    const duration = Number(video.duration || 0);
    const primaryThumbnail = video.thumbnailUrl || getFirstGeneratedThumbnailUrl(video.generatedThumbnails) || '';
    return {
        id: String(video._id),
        slug: video.slug,
        title: video.title,
        description: video.description,
        thumbnail: primaryThumbnail,
        media: {
            hlsMasterUrl: video.hlsMasterUrl || '',
            thumbnailUrl: primaryThumbnail,
            generatedThumbnails: normalizeGeneratedThumbnails(video.generatedThumbnails, duration),
            spriteSheetUrl: video.spriteSheetUrl || '',
            vttUrl: video.vttUrl || '',
            duration,
            // 'landscape' | 'portrait' (classified by the processing pipeline
            // from the probed source dimensions). Lets the frontend render
            // hover previews differently per orientation without guessing.
            orientation: video.orientation || 'landscape',
            // Numeric source aspect ratio (width / height) from the probe.
            // Lets the frontend size portrait hover previews to the video's
            // real proportions instead of the stretched sprite-tile shape.
            aspectRatio:
                Number(video.mediaWidth) > 0 && Number(video.mediaHeight) > 0
                    ? Number(video.mediaWidth) / Number(video.mediaHeight)
                    : null,
        },
        stats: {
            views: video.stats?.viewsCount || 0,
            likes: video.stats?.likesCount || 0,
            dislikes: video.stats?.dislikesCount || 0,
            comments: video.stats?.commentsCount || 0,
        },
        categories,
        category: categories[0] || null,
        uploader: video.uploaderId ? {
            id: String(video.uploaderId._id || video.uploaderId),
            name: video.uploaderId.name || '',
            image: video.uploaderId.image || '',
        } : null,
        status: video.status,
        isFeatured: video.isFeatured || false,
        isPremium: video.isPremium || false,
        uploadDate: video.createdAt,
    };
};

const normalizeGeneratedThumbnails = (generatedThumbnails = [], duration = 0) => {
    if (!Array.isArray(generatedThumbnails)) return [];

    return generatedThumbnails
        .map((thumb, index) => {
            if (!thumb) return null;

            if (typeof thumb === 'string') {
                const match = thumb.match(/frame[_-]?(\d+(?:\.\d+)?)/i);
                const parsedPercent = match ? Number(match[1]) : null;
                const time = parsedPercent != null && duration > 0
                    ? Math.min((parsedPercent / 100) * duration, duration)
                    : index === 0
                        ? 0
                        : Math.min((index / Math.max(generatedThumbnails.length, 1)) * duration, duration);

                return {
                    url: thumb,
                    time,
                };
            }

            if (typeof thumb === 'object') {
                const url = thumb.url || thumb.src || thumb.image || thumb.thumbnailUrl || '';
                if (!url) return null;

                return {
                    url,
                    time: Number(thumb.time ?? 0),
                };
            }

            return null;
        })
        .filter(Boolean);
};

/**
 * Transform video document to detailed API response schema (for single video endpoint)
 * Expects video to have populated category, uploader, and tags fields
 */
export const transformVideoToDetailedSchema = (video, userInteraction = {}) => {
    const categories = normalizeVideoCategories(video)
    const duration = Number(video.duration || 0);
    const primaryThumbnail = video.thumbnailUrl || getFirstGeneratedThumbnailUrl(video.generatedThumbnails) || '';

    return {
        id: String(video._id),
        title: video.title,
        slug: video.slug,
        description: video.description,
        thumbnail: primaryThumbnail,
        media: {
            rawFileUrl: video.rawFileUrl || '',
            hlsMasterUrl: video.hlsMasterUrl || '',
            thumbnailUrl: primaryThumbnail,
            generatedThumbnails: normalizeGeneratedThumbnails(video.generatedThumbnails, duration),
            spriteSheetUrl: video.spriteSheetUrl || '',
            vttUrl: video.vttUrl || '',
            duration,
            // 'landscape' | 'portrait' (classified by the processing pipeline
            // from the probed source dimensions). Lets the frontend render
            // hover previews differently per orientation without guessing.
            orientation: video.orientation || 'landscape',
            // Numeric source aspect ratio (width / height) from the probe.
            // Lets the frontend size portrait hover previews to the video's
            // real proportions instead of the stretched sprite-tile shape.
            aspectRatio:
                Number(video.mediaWidth) > 0 && Number(video.mediaHeight) > 0
                    ? Number(video.mediaWidth) / Number(video.mediaHeight)
                    : null,
            resolutionsAvailable: Array.isArray(video.resolutionsAvailable) ? video.resolutionsAvailable : [],
            processingProgress: Number(video.processingProgress || 0),
            processingError: video.processingError || '',
        },
        status: video.status,
        stats: {
            views: video.stats?.viewsCount || 0,
            likes: video.stats?.likesCount || 0,
            dislikes: video.stats?.dislikesCount || 0,
            comments: video.stats?.commentsCount || 0,
        },
        categories,
        category: categories[0] || null,
        uploader: video.uploaderId ? {
            id: String(video.uploaderId._id || video.uploaderId),
            name: video.uploaderId.name || '',
            image: video.uploaderId.image || '',
        } : null,
        tags: Array.isArray(video.tagIds) ? video.tagIds.map(tag => ({
            id: String(tag._id || tag),
            name: tag.name || '',
            slug: tag.slug || '',
        })) : [],
        isFeatured: video.isFeatured || false,
        isPremium: video.isPremium || false,
        viewer: {
            reaction: userInteraction.reaction || null,
            saved: userInteraction.saved || false,
            reported: Boolean(userInteraction.reported),
            commented: Boolean(userInteraction.commented),
        },
        timestamps: {
            createdAt: video.createdAt,
            updatedAt: video.updatedAt,
        },
    };
};

export const getPaginatedVideos = async ({
    feed = "home",
    page,
    limit,
    skip,
    category,
    search,
    sort,
    duration
}) => {
    // Search page filters and sort options still need the search feed when
    // the query is empty (for example, duration-only filtering).
    if (search || (duration && duration !== 'all') || (sort && sort !== 'relevance')) {
        return getSearchFeedVideos({ page, limit, skip, category, search, sort, duration });
    }

    if (feed === "trending") {
        return getTrendingFeedVideos({ page, limit, skip, category, search });
    }

    if (feed === "most-viewed") {
        return getMostViewedFeedVideos({ page, limit, skip, category, search });
    }

    if (feed === "new") {
        return getNewFeedVideos({ page, limit, skip, category, search });
    }

    return getHomeFeedVideos({ page, limit, skip, category, search });
};

// Get single video
export const getVideoById = async (id) => {
    if (!id || !isValidId(id)) return null;
    const video = withUploader(await getPgVideoById(id));
    if (!video) return null;
    if (!PUBLIC_VIDEO_STATUSES.includes(video.status)) return null;
    return transformVideoToSchema(video);
};

// Get single video with detailed information (including tags and timestamps)
export const getVideoByIdDetailed = async (id, userInteraction = {}) => {
    if (!id || !isValidId(id)) return null;
    const video = withUploader(await getPgVideoById(id));
    if (!video) return null;
    if (!PUBLIC_VIDEO_STATUSES.includes(video.status)) return null;
    return transformVideoToDetailedSchema(video, userInteraction);
};

// Get featured videos sorted by createdAt (fallback when featuredRank not present)
export const getFeaturedVideos = async ({ limit = 5 } = {}) => {
    const docs = await listPgFeaturedVideos(limit)
    return docs.map((doc) => transformVideoToSchema(withUploader(doc)))
};

// Atomically increment a video's view count and return the updated views number
export const incrementVideoViews = async (id) => {
    if (!id || !isValidId(id)) return null;
    const views = await incrementPublishedViewCount(id)
    return views == null ? null : Number(views)
};
