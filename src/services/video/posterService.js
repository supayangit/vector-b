// Poster / Keyframe Thumbnail Extraction Service
// - Grabs 4 standalone keyframes from the raw upload: default.jpg (the
//   primary video card poster) plus frame_25 / frame_50 / frame_75
//   snapshots at the video's quarter/half/three-quarter marks.
// - `default` is captured at the 50% mark (usually the most representative
//   frame of a video) and is what shows up on cards before an admin picks
//   a different one - it's intentionally NOT the same frame as frame_50,
//   though it starts out identical, so overwriting one later (e.g. once
//   an admin selects a different poster) never touches the other.
// - Normalizes every frame to a 16:9 (1280x720) JPEG via sharp so posters
//   are consistent regardless of the source video's aspect ratio.
//
// This module is intentionally standalone (no DB access) so hlsService.js
// can call it as one step of the larger pipeline and unit-test it in
// isolation later if needed.

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import ffmpeg from 'fluent-ffmpeg'
import sharp from 'sharp'
import { logFfmpegExit, registerFfmpegProcess, updateFfmpegProcess } from '../../utils/diagnosticLogger.js'
import { getLimiter } from '../../utils/ffmpegConcurrencyLimiter.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// src/services/video -> src -> VECTOR-server -> uploads/posters
export const POSTER_ROOT_DIR = path.join(__dirname, '..', '..', '..', 'uploads', 'posters')

fs.mkdirSync(POSTER_ROOT_DIR, { recursive: true })

export const POSTER_WIDTH = 1280
export const POSTER_HEIGHT = 720

// Every keyframe extracted per video, per the Phase 2 spec: the primary
// "default" poster plus three snapshots at the 25/50/75% duration marks.
const KEYFRAME_DEFS = [
	{ name: 'default', fraction: 0.50 },
	{ name: 'frame_25', fraction: 0.25 },
	{ name: 'frame_50', fraction: 0.50 },
	{ name: 'frame_75', fraction: 0.75 },
]

/**
 * Captures one frame at `timestampSeconds`, writes a temp PNG, then
 * re-encodes it through sharp into a 16:9 JPEG at `outputDir/name.jpg`.
 * 
 * Respects source dimensions to avoid unnecessary upscaling.
 * Output resolution is min(POSTER_WIDTH, sourceWidth) Ã— 16:9 aspect.
 * 
 * @param {string} rawFilePath - Path to source video
 * @param {number} timestampSeconds - Exact timestamp to capture  
 * @param {string} outputDir - Directory for output files
 * @param {string} name - Base name (used in filenames and logs)
 * @param {Object} meta - Metadata { videoId, jobId, sourceWidth, sourceHeight }
 */
const captureFrame = (rawFilePath, timestampSeconds, outputDir, name, meta = {}) => {
	const tempFilename = `${name}-raw.png`
	const finalFilename = `${name}.jpg`
	const finalPath = path.join(outputDir, finalFilename)
	const startedAt = Date.now()

	// Calculate capture dimensions that don't upscale source
	const sourceWidth = meta.sourceWidth || POSTER_WIDTH
	const sourceHeight = meta.sourceHeight || POSTER_HEIGHT
	
	// Target width: at most POSTER_WIDTH, but don't exceed source
	const targetWidth = Math.min(POSTER_WIDTH, sourceWidth)
	// Calculate height to maintain aspect ratio (preserve source AR, then fit to 16:9)
	const aspectRatio = (sourceWidth || 1) / (sourceHeight || 1)
	const targetHeight = Math.max(1, Math.round(targetWidth / aspectRatio))
	
	// FFmpeg screenshot size: only scale down, never up; ? means preserve aspect for height
	const captureSize = `${targetWidth}x?`
	
	console.log(
		`[Poster][calculate] frame=${name} video=${meta.videoId||'unknown'} ` +
		`sourceW=${sourceWidth} sourceH=${sourceHeight} ` +
		`targetW=${targetWidth} targetH=${targetHeight} ` +
		`captureSize=${captureSize}`
	)

	// Wrap FFmpeg operation in the concurrency limiter
	return getLimiter().acquire(
		() => new Promise((resolve, reject) => {
			const cmd = ffmpeg(rawFilePath)
				.on('start', (cmdLine) => {
					const pid = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || null
					if (pid) {
						registerFfmpegProcess({
							pid,
							parentPid: process.pid,
							purpose: `poster:${name}`,
							videoId: meta.videoId || 'unknown',
							jobId: meta.jobId || 'unknown',
							startedAt,
							cmdLine,
						})
					}
					console.log(`[Poster][start] capture ${name} video=${meta.videoId||'unknown'} job=${meta.jobId||'unknown'} pid=${pid} cmd=${cmdLine} timestamp=${timestampSeconds}`)
				})
				.on('progress', (progress) => {
					const pid = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || null
					if (pid) updateFfmpegProcess(pid, { progress: progress.percent ? `${progress.percent}%` : progress.timemark || 'unknown', elapsedMs: Date.now() - startedAt, lastUpdatedAt: Date.now() })
					console.log(`[Poster][progress] capture ${name} video=${meta.videoId||'unknown'} job=${meta.jobId||'unknown'} timemark=${progress.timemark || ''} frames=${progress.frames || ''}`)
				})
				.on('error', (err) => {
					const pid = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || null
					if (pid) updateFfmpegProcess(pid, { state: 'stopped', error: err?.message || String(err), elapsedMs: Date.now() - startedAt, lastUpdatedAt: Date.now() })
					logFfmpegExit({ pid, purpose: `poster:${name}`, videoId: meta.videoId || 'unknown', jobId: meta.jobId || 'unknown', exitCode: null, signal: null, startedAt, elapsedMs: Date.now() - startedAt, error: err?.message || String(err), stderr: null })
					reject(new Error(`Keyframe capture (${name}) failed: ${err.message}`))
				})
				.on('end', async () => {
					const pid = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || null
					if (pid) updateFfmpegProcess(pid, { state: 'stopped', exitCode: 0, signal: null, elapsedMs: Date.now() - startedAt, progress: '100%', lastUpdatedAt: Date.now() })
					const tempPath = path.join(outputDir, tempFilename)
					try {
						// Resize/crop to a consistent 16:9 card and re-compress as a
						// reasonably-sized JPEG for thumbnail delivery.
						// Use max dimensions to ensure quality, but fit: 'cover' will crop/scale appropriately
						await sharp(tempPath)
							.resize(Math.min(POSTER_WIDTH, sourceWidth), Math.min(POSTER_HEIGHT, sourceHeight), { fit: 'cover', position: 'centre' })
							.jpeg({ quality: 80, mozjpeg: true })
							.toFile(finalPath)

						fs.unlink(tempPath, () => {})

						resolve({ name, path: finalPath })
					} catch (err) {
						reject(new Error(`Keyframe post-processing (${name}) failed: ${err.message}`))
					}
				})
				.screenshots({
					timestamps: [timestampSeconds],
					filename: tempFilename,
					folder: outputDir,
					size: captureSize,
				})
		}),
		{ videoId: meta.videoId, jobId: meta.jobId, purpose: `poster:${name}` }
	)
}

/**
 * Extracts default.jpg + frame_25/50/75.jpg for one video, scaled via sharp
 * to an appropriate size that respects source dimensions.
 * 
 * Uses FFmpeg concurrency limiter to ensure only 1 poster capture runs at a time.
 *
 * @param {string} videoId - Video ID  
 * @param {string} rawFilePath - Path to raw source file
 * @param {number} durationSeconds - Total video duration
 * @param {Object} meta - Metadata { videoId, jobId, sourceWidth, sourceHeight }
 * @returns {Promise<{ posterUrl: string, thumbnails: { name: string, url: string }[] }>}
 */
export const extractKeyframes = async (videoId, rawFilePath, durationSeconds = 0, meta = {}) => {
	const outputDir = path.join(POSTER_ROOT_DIR, String(videoId))
	fs.mkdirSync(outputDir, { recursive: true })

	// All poster captures are serialized through the FFmpeg limiter.
	// Even though we iterate sequentially, the limiter ensures that if
	// other video jobs are enqueued, poster captures and HLS transcodes
	// won't run concurrently.
	const captured = []
	for (const def of KEYFRAME_DEFS) {
		const timestamp = Math.max(0, (durationSeconds || 0) * def.fraction)
		// eslint-disable-next-line no-await-in-loop
		const result = await captureFrame(rawFilePath, timestamp, outputDir, def.name, meta)
		captured.push(result)
	}

	const thumbnails = captured.map(({ name }) => ({
		name,
		url: `/uploads/posters/${videoId}/${name}.jpg`,
	}))

	const defaultThumb = thumbnails.find((t) => t.name === 'default')

	return {
		posterUrl: defaultThumb.url,
		thumbnails,
	}
}

export default { extractKeyframes, POSTER_ROOT_DIR, POSTER_WIDTH, POSTER_HEIGHT }

