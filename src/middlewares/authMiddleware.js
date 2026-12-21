// VECTOR-server/src/middlewares/authMiddleware.js
import { getAuth } from "../config/betterAuth.js";
import { fromNodeHeaders } from "better-auth/node";

export const requireAuth = async (req, res, next) => {
  try {
    const session = await getAuth().api.getSession({
      headers: fromNodeHeaders(req.headers),
    });

    if (!session) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Please sign in to access this resource.",
      });
    }

    // Attach user and session to the request object
    req.user = session.user;
    req.session = session.session;
    next();
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Authentication validation failed.",
      error: error.message,
    });
  }
};

//Role-based authorization guard
export const requireRole = (role) => {
  const allowedRoles = (Array.isArray(role) ? role : [role]).map((value) => String(value || "").toLowerCase());
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(String(req.user.role || "").toLowerCase())) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: Insufficient privileges.",
      });
    }
    next();
  };
};

// ---- Admin roles (server mirror of frontend src/lib/auth/roles.js) ----------
// Centralized server-side authorization definition: verifyAdmin is built on
// requireRole with this list's canonical role, and the premium entitlement
// service consumes the same list â€” so the Admin Premium bypass can never
// drift from actual admin authorization. Keep in sync with the frontend
// ADMIN_ROLES (separate runtime â€” manual mirror, see the frontend roles.js).
export const ADMIN_ROLES = ["admin", "administrator", "superadmin"];

export const isAdminRole = (role) =>
  ADMIN_ROLES.includes(String(role || "").toLowerCase());
