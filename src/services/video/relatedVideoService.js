import { getPublicVideoById, listRelatedVideoCandidates } from '../../repositories/videoRepository.js'
import { isValidId } from '../../utils/id.js'
import { transformVideoToSchema } from "./videoService.js";

const toId = (value) => String(value?._id || value || '')
const withUploader = (video) => ({ ...video, uploaderId: video.uploader || null })

const normalizeText = (value = '') => String(value || '')
  .toLowerCase()
  .replace(/[^\w\s]/g, ' ')
  .split(/\s+/)
  .map((word) => word.trim())
  .filter(Boolean)

const computeMetadataScore = (currentVideo, candidate) => {
  const currentTitleWords = new Set(normalizeText(currentVideo.title));
  const currentDescriptionWords = new Set(normalizeText(currentVideo.description));
  const currentTagIds = new Set((currentVideo.tagIds || []).map(toId));
  const currentCategoryIds = (currentVideo.categoryIds || []).map(toId);

  const candidateTitleWords = normalizeText(candidate.title);
  const candidateDescriptionWords = normalizeText(candidate.description);
  const candidateTagIds = new Set((candidate.tagIds || []).map(toId));
  const candidateCategoryIds = (candidate.categoryIds || []).map(toId);

  let score = 0;

  if (candidateCategoryIds.some((id) => currentCategoryIds.includes(id))) {
    score += 120;
  }

  let sharedTagCount = 0;
  for (const tagId of currentTagIds) {
    if (candidateTagIds.has(tagId)) sharedTagCount += 1;
  }
  score += sharedTagCount * 40;

  const titleWordSet = new Set(candidateTitleWords);
  let titleMatchCount = 0;
  for (const word of currentTitleWords) {
    if (titleWordSet.has(word)) titleMatchCount += 1;
    else if (candidateTitleWords.some((candidateWord) => candidateWord.includes(word) || word.includes(candidateWord))) {
      titleMatchCount += 0.5;
    }
  }
  score += titleMatchCount * 18;

  const descWordSet = new Set(candidateDescriptionWords);
  let descriptionMatchCount = 0;
  for (const word of currentDescriptionWords) {
    if (descWordSet.has(word)) descriptionMatchCount += 1;
    else if (candidateDescriptionWords.some((candidateWord) => candidateWord.includes(word) || word.includes(candidateWord))) {
      descriptionMatchCount += 0.5;
    }
  }
  score += descriptionMatchCount * 8;

  const currentTitle = String(currentVideo.title || '').toLowerCase();
  const candidateTitle = String(candidate.title || '').toLowerCase();
  if (candidateTitle === currentTitle) score += 80;
  if (candidateTitle.includes(currentTitle) || currentTitle.includes(candidateTitle)) score += 30;

  const currentDescription = String(currentVideo.description || '').toLowerCase();
  const candidateDescription = String(candidate.description || '').toLowerCase();
  if (candidateDescription.includes(currentDescription) || currentDescription.includes(candidateDescription)) score += 15;

  const currentSlug = String(currentVideo.slug || '').toLowerCase();
  const candidateSlug = String(candidate.slug || '').toLowerCase();
  if (candidateSlug === currentSlug) score += 20;
  if (candidateSlug.includes(currentSlug) || currentSlug.includes(candidateSlug)) score += 10;

  return score;
};

export const getRelatedVideos = async (currentVideoId, { page = 1, limit = 20 } = {}) => {
  if (!isValidId(String(currentVideoId || ''))) return { videos: [], totalItems: 0 }
  const currentVideo = await getPublicVideoById(String(currentVideoId));
  if (!currentVideo) return { videos: [], totalItems: 0 };
  if (currentVideo.status !== 'published') return { videos: [], totalItems: 0 }

  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.max(1, Number(limit) || 20);

  const candidates = await listRelatedVideoCandidates(currentVideo._id)

  const scoredCandidates = candidates
    .map((doc) => ({
      doc,
      score: computeMetadataScore(currentVideo, doc),
    }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return Number(b.doc?.stats?.viewsCount || 0) - Number(a.doc?.stats?.viewsCount || 0);
    });

  const totalItems = scoredCandidates.length;
  const skip = (safePage - 1) * safeLimit;
  const selection = scoredCandidates
    .slice(skip, skip + safeLimit)
    .map(({ doc }) => transformVideoToSchema(withUploader(doc)));

  return { videos: selection, totalItems };
};
