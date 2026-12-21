import {
  getWatchHistoryEntryForUser,
  getWatchHistoryVideos,
  getWatchHistoryVideosForUser,
  addOrUpdateWatchEntry,
} from '../services/watchHistoryService.js';
import { isAdminRole } from '../middlewares/authMiddleware.js'

const getAuthenticatedUserId = (req) => {
  if (!req.user) return null;
  return String(req.user.id || req.user._id || '');
};

export const listWatchHistory = async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized: Please sign in to access watch history.' });
    }

    const { page, limit, videoId } = req.query;
    if (videoId) {
      const result = await getWatchHistoryEntryForUser(userId, videoId);
      return res.status(200).json({ success: true, data: result || null });
    }

    const result = await getWatchHistoryVideosForUser(userId, { page, limit });
    return res.status(200).json(result);
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const getUserWatchHistory = async (req, res) => {
  try {
    const authUserId = getAuthenticatedUserId(req);
    if (!authUserId) {
      return res.status(401).json({ success: false, message: 'Unauthorized: Please sign in to access watch history.' });
    }

    const requestedUserId = String(req.params.userId || '');
    if (!requestedUserId) {
      return res.status(400).json({ success: false, message: 'userId is required' });
    }

    if (requestedUserId !== authUserId && !isAdminRole(req.user?.role)) {
      return res.status(403).json({ success: false, message: 'Forbidden: You can only view your own watch history.' });
    }

    const { page, limit } = req.query;
    const result = await getWatchHistoryVideosForUser(requestedUserId, { page, limit });
    return res.status(200).json(result);
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const upsertWatchEntry = async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized: Please sign in to update watch history.' });
    }

    const entry = req.body || {};
    const videoId = String(entry.videoId || '');
    if (!videoId) {
      return res.status(400).json({ success: false, message: 'videoId is required' });
    }

    const created = await addOrUpdateWatchEntry({
      ...entry,
      userId,
      progress: entry.progress,
      duration: entry.duration,
      completed: entry.completed,
    });

    return res.status(201).json({ success: true, data: created });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export default { listWatchHistory, getUserWatchHistory, upsertWatchEntry };
