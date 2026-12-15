// Admin Middleware
// - verifyAdmin
import {requireAuth, requireRole } from "./authMiddleware.js";

export const verifyAdmin =[requireAuth, requireRole("admin")];

export default verifyAdmin;
