import { searchVideos } from "../../repositories/videoRepository.js";
import { transformVideoToSchema } from "./videoService.js";

/**
 * getSearchFeedVideos
 * Performs a global video search across title, category.name, tag.name, description
 * Applies duration filter, sort options, and returns paginated results with totalItems
 */
export const getSearchFeedVideos = async ({ page, limit, skip, category, search = '', sort = 'relevance', duration = 'all' }) => {
  // Phase 7: PostgreSQL search (replaces MongoDB Video.aggregate pipeline).
  const { videos, total } = await searchVideos({ page, limit, skip, category, search, sort, duration });

  const resultVideos = videos.map((video) => transformVideoToSchema(video));

  return { videos: resultVideos, totalItems: total };
};
