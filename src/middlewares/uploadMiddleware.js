// Upload Middleware
// - Handles multipart/form-data ingestion of raw video files via Multer
// - Streams files directly to disk at uploads/raw/ (never buffers in memory)
// - Enforces a 500MB size ceiling and a MIME type whitelist before the
//   controller ever sees the request

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import multer from 'multer'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// Resolve relative to this file (not process.cwd()) so the destination is
// correct no matter where `npm run dev` / `node src/server.js` is invoked from.
// src/middlewares -> src -> VECTOR-server -> uploads/raw
export const RAW_UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads', 'raw')

// These directories are git-ignored staging folders, so they may not exist
// on a fresh clone / fresh deploy. Create them eagerly on module load.
fs.mkdirSync(RAW_UPLOAD_DIR, { recursive: true })

export const MAX_RAW_VIDEO_SIZE_BYTES = 500 * 1024 * 1024 // 500 MB

// Whitelisted raw video containers accepted for ingestion
export const ALLOWED_VIDEO_MIME_TYPES = new Set([
	'video/mp4', // .mp4
	'video/quicktime', // .mov
	'video/x-matroska', // .mkv
])

const storage = multer.diskStorage({
	destination: (req, file, cb) => {
		cb(null, RAW_UPLOAD_DIR)
	},
	filename: (req, file, cb) => {
		// Strip anything that isn't filesystem-safe from the original name,
		// then prefix with a timestamp so concurrent uploads never collide.
		const safeOriginalName = file.originalname
			.trim()
			.replace(/[^a-zA-Z0-9.\-_]/g, '_')
		cb(null, `${Date.now()}-${safeOriginalName}`)
	},
})

const fileFilter = (req, file, cb) => {
	if (!ALLOWED_VIDEO_MIME_TYPES.has(file.mimetype)) {
		const error = new Error(
			`Unsupported file type "${file.mimetype}". Only MP4, MOV, and MKV video files are allowed.`
		)
		error.code = 'UNSUPPORTED_FILE_TYPE'
		return cb(error)
	}
	cb(null, true)
}

// Base multer instance, exported in case other routes need custom field
// configs (e.g. multiple files) beyond the single-file wrapper below.
export const uploadMiddleware = multer({
	storage,
	fileFilter,
	limits: {
		fileSize: MAX_RAW_VIDEO_SIZE_BYTES,
	},
})

// Express error-handling for Multer doesn't flow through the normal
// `errorHandlerMiddleware` cleanly (that middleware keys off `err.status`,
// which Multer/plain errors don't set), so we translate Multer/file-filter
// errors into consistent JSON responses right where they occur.
export const uploadRawVideo = (req, res, next) => {
	uploadMiddleware.single('video')(req, res, (err) => {
		if (!err) return next()

		if (err instanceof multer.MulterError) {
			if (err.code === 'LIMIT_FILE_SIZE') {
				return res.status(413).json({
					success: false,
					message: `File exceeds the ${MAX_RAW_VIDEO_SIZE_BYTES / (1024 * 1024)}MB upload limit.`,
				})
			}
			return res.status(400).json({ success: false, message: err.message })
		}

		if (err.code === 'UNSUPPORTED_FILE_TYPE') {
			return res.status(400).json({ success: false, message: err.message })
		}

		// Unexpected error (disk full, permissions, etc.) - let it surface as 500
		return next(err)
	})
}

export default uploadMiddleware

