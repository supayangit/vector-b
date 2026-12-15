import { fromNodeHeaders } from 'better-auth/node';
import { getAuth } from '../config/betterAuth.js';
import {
  getVideoInteractionsByUser,
  createVideoInteraction,
  getInteractionVideos
} from '../services/videoInteractionService.js';
import { isAdminRole } from '../middlewares/authMiddleware.js'

const resolveSessionUserId = async (req) => {
  if (req.user && (req.user.id || req.user._id)) return String(req.user.id || req.user._id);

  try {
    const session = await getAuth().api.getSession({ headers: fromNodeHeaders(req.headers) });
    return session?.user?.id || session?.user?._id || null;
  } catch {
    return null;
  }
};

const normalizeUserId = async (req) => {
  if (req.params?.userId) return String(req.params.userId);
  const authenticatedUserId = await resolveSessionUserId(req);
  if (authenticatedUserId) return String(authenticatedUserId);
  if (req.body?.userId) return String(req.body.userId);
  return null;
};

export const listVideoInteractions = async (req, res) => {
  try {
    const { type, page, limit } = req.query;
    const userId = String(req.user?.id || req.user?._id || '')

    if (type) {
      const result = await getInteractionVideos({ type, page, limit, userId });
      return res.status(200).json(result);
    }

    const data = await getVideoInteractionsByUser(userId);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const getUserVideoInteractions = async (req, res) => {
  try {
    const userId = await normalizeUserId(req);
    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId is required' });
    }
		const authenticatedId = String(req.user?.id || req.user?._id || '')
		if (userId !== authenticatedId && !isAdminRole(req.user?.role)) {
			return res.status(403).json({ success: false, message: 'You can only view your own video interactions.' })
		}

    const data = await getVideoInteractionsByUser(userId);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const addVideoInteraction = async (req, res) => {
  try {
    const entry = req.body;
    const userId = await normalizeUserId(req);

    if (!entry || !entry.videoId) {
      return res.status(400).json({ success: false, message: 'videoId is required' });
    }

    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized: missing user context' });
    }

    const payload = {
      userId,
      videoId: entry.videoId,
      interaction: entry.interaction,
    };

    const created = await createVideoInteraction(payload);
    return res.status(201).json({ success: true, data: created });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export default { listVideoInteractions, getUserVideoInteractions, addVideoInteraction };
