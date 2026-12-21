// User Controller
// - getSingleUser

import { getUserById } from '../services/userService.js';
import { isAdminRole } from '../middlewares/authMiddleware.js'

export const getSingleUser = async (req, res) => {
  try {
    const userId = String(req.user?.id || req.user?._id || '')
    const isAdmin = isAdminRole(req.user?.role)
    if (String(req.params.id) !== userId && !isAdmin) {
      return res.status(403).json({ success: false, message: 'You can only view your own profile.' })
    }
    const user = await getUserById(req.params.id);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    res.status(200).json({
      success: true,
      data: user
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch user profile'
    });
  }
};

export default { getSingleUser };
