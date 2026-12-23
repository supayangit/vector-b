import cors from "cors";
import { FRONTEND_URL } from "./env.js";

const allowedOrigins = new Set([
    "https://VECTORxx.vercel.app",
    "https://www.VECTORxx.vercel.app",
    "https://vectornow.site",
    "https://www.vectornow.site",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    FRONTEND_URL,
].filter(Boolean));

const corsOptions = {
    origin(origin, callback) {
        // Requests without an Origin header (server-to-server, curl, etc.) should be allowed.
        if (!origin) return callback(null, true);
        if (allowedOrigins.has(origin)) {
            return callback(null, true);
        }
        return callback(new Error(`CORS blocked for origin: ${origin}`), false);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
        "Content-Type",
        "Authorization",
        "Accept",
        "X-Requested-With",
        "Cache-Control",
    ],
    exposedHeaders: ["Content-Type", "Cache-Control"],
    optionsSuccessStatus: 204,
};

export default (req, res, next) => {
    const handler = cors(corsOptions);
    handler(req, res, (err) => {
        if (err) {
            console.warn(`[CORS] blocked origin=${req.headers.origin || 'none'} method=${req.method} path=${req.originalUrl || req.url}`)
            return res.status(403).json({ success: false, message: 'CORS policy denied this origin' });
        }
        next();
    });
};
