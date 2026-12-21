// Admin Middleware
// - verifyAdmin
import { ADMIN_ROLES, requireAuth, requireRole } from "./authMiddleware.js";

export const verifyAdmin =[requireAuth, requireRole(ADMIN_ROLES)];

export default verifyAdmin;
