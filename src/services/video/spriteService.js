// Seek-Preview Sprite Sheet Service
// - Produces the assets that power the "seek preview" thumbnail that pops
//   up while a user drags the progress-bar scrubber: one lightweight
//   sprite sheet (a grid of tiny frames) plus a WebVTT file mapping
//   timeline seconds to pixel coordinates on that sheet.
// - Deliberately separate from posterService.js: those are 3-4 full-size
//   (1280x720) card thumbnails; this is 1 small (~100-200KB) grid image
//   made of dozens of micro (160x90) tiles, so the browser only ever
//   fires a single HTTP request for the whole scrub-preview experience
//   instead of one request per hover position.

import fs from 'fs'
import path from 'path'
import ffmpeg from 'fluent-ffmpeg'
import { logFfmpegExit, registerFfmpegProcess, updateFfmpegProcess } from '../../utils/diagnosticLogger.js'
import { getLimiter } from '../../utils/ffmpegConcurrencyLimiter.js'

export const SPRITE_TILE_WIDTH = 160
export const SPRITE_TILE_HEIGHT = 90
export const SPRITE_INTERVAL_SECONDS = 5 // one tile every 5s of source video
export const SPRITE_MAX_COLUMNS = 10

const pad2 = (n) => String(n).padStart(2, '0')
const pad3 = (n) => String(n).padStart(3, '0')

const formatVttTimestamp = (totalSeconds) => {
	const safeSeconds = Math.max(0, totalSeconds)
	const ms = Math.round((safeSeconds % 1) * 1000)
	const wholeSeconds = Math.floor(safeSeconds)
	const hh = pad2(Math.floor(wholeSeconds / 3600))
	const mm = pad2(Math.floor((wholeSeconds % 3600) / 60))
	const ss = pad2(wholeSeconds % 60)
	return `${hh}:${mm}:${ss}.${pad3(ms)}`
}

const writeVttFile = (vttPath, { frameCount, columns, durationSeconds, spriteFilename }) => {
	const lines = ['WEBVTT', '']

	for (let i = 0; i < frameCount; i += 1) {
		const start = i * SPRITE_INTERVAL_SECONDS
		const end = Math.min((i + 1) * SPRITE_INTERVAL_SECONDS, durationSeconds || start + SPRITE_INTERVAL_SECONDS)
		const col = i % columns
		const row = Math.floor(i / columns)
		const x = col * SPRITE_TILE_WIDTH
		const y = row * SPRITE_TILE_HEIGHT

		lines.push(`${formatVttTimestamp(start)} --> ${formatVttTimestamp(end)}`)
		lines.push(`${spriteFilename}#xywh=${x},${y},${SPRITE_TILE_WIDTH},${SPRITE_TILE_HEIGHT}`)
		lines.push('')
	}

	fs.writeFileSync(vttPath, lines.join('\n'))
}

/**
 * Writes sprite.jpg (a grid of SPRITE_TILE_WIDTHxSPRITE_TILE_HEIGHT tiles,
 * one per SPRITE_INTERVAL_SECONDS of video) plus thumbnails.vtt (timeline
 * -> sprite.jpg#xywh=... coordinates) into the video's HLS output directory.
 * 
 * Queued through the FFmpeg concurrency limiter to ensure only 1 sprite
 * generation runs at a time, preventing memory exhaustion when multiple
 * video jobs are processing simultaneously.
 *
 * @param {string} videoId
 * @param {string} rawFilePath
 * @param {number} durationSeconds
 * @param {string} outputDir - the video's uploads/hls/[videoId] directory
 * @param {Object} meta - Metadata { videoId, jobId }
 * @returns {Promise<{ spriteUrl: string, vttUrl: string }>}
 */
export const generateSpriteSheet = (videoId, rawFilePath, durationSeconds, outputDir, meta = {}) => {
	const frameCount = Math.max(1, Math.ceil((durationSeconds || 0) / SPRITE_INTERVAL_SECONDS))
	const columns = Math.min(SPRITE_MAX_COLUMNS, frameCount)
	const rows = Math.ceil(frameCount / columns)

	const spriteFilename = 'sprite.jpg'
	const vttFilename = 'thumbnails.vtt'
	const spritePath = path.join(outputDir, spriteFilename)
	const vttPath = path.join(outputDir, vttFilename)

	// Wrap FFmpeg sprite generation in concurrency limiter
	return getLimiter().acquire(
		() => new Promise((resolve, reject) => {
			const cmd = ffmpeg(rawFilePath)
			const opMeta = { operation: 'sprite', ...meta }
			const startedAt = Date.now()
			cmd
				.complexFilter([
					`fps=1/${SPRITE_INTERVAL_SECONDS},scale=${SPRITE_TILE_WIDTH}:${SPRITE_TILE_HEIGHT},tile=${columns}x${rows}`,
				])
				.output(spritePath)
				.on('start', (cmdLine) => {
					const pid = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || null
					if (pid) {
						registerFfmpegProcess({
							pid,
							parentPid: process.pid,
							purpose: 'sprite',
							videoId: meta.videoId || 'unknown',
							jobId: meta.jobId || 'unknown',
							startedAt,
							cmdLine,
						})
					}
					console.log(`[Sprite][start] ${opMeta.operation} video=${meta.videoId||'unknown'} job=${meta.jobId||'unknown'} pid=${pid} cmd=${cmdLine}`)
				})
				.on('progress', (progress) => {
					const pid = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || null
					if (pid) updateFfmpegProcess(pid, { progress: progress.percent ? `${progress.percent}%` : progress.timemark || 'unknown', elapsedMs: Date.now() - startedAt, lastUpdatedAt: Date.now() })
					console.log(`[Sprite][progress] video=${meta.videoId||'unknown'} job=${meta.jobId||'unknown'} timemark=${progress.timemark || ''} frames=${progress.frames || ''}`)
				})
				.on('error', (err, stdout, stderr) => {
					const pid = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || null
					const elapsed = Date.now() - startedAt
					if (pid) updateFfmpegProcess(pid, { state: 'stopped', error: err?.message || String(err), stderr: stderr ? String(stderr).slice(0, 400) : '', elapsedMs: elapsed, lastUpdatedAt: Date.now() })
					logFfmpegExit({ pid, purpose: 'sprite', videoId: meta.videoId || 'unknown', jobId: meta.jobId || 'unknown', exitCode: null, signal: null, startedAt, elapsedMs: elapsed, error: err?.message || String(err), stderr: stderr ? String(stderr).slice(0, 400) : '' })
					reject(new Error(`Sprite sheet generation failed: ${stderr || err.message} elapsedMs=${elapsed}`))
				})
				.on('end', () => {
					const pid = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || null
					if (pid) updateFfmpegProcess(pid, { state: 'stopped', exitCode: 0, signal: null, elapsedMs: Date.now() - startedAt, progress: '100%', lastUpdatedAt: Date.now() })
					try {
						writeVttFile(vttPath, { frameCount, columns, durationSeconds, spriteFilename })
						console.log(`[Sprite][end] video=${meta.videoId||'unknown'} job=${meta.jobId||'unknown'} elapsedMs=${Date.now()-startedAt}`)
						resolve({
							spriteUrl: `/uploads/hls/${videoId}/${spriteFilename}`,
							vttUrl: `/uploads/hls/${videoId}/${vttFilename}`,
						})
					} catch (err) {
						reject(new Error(`WebVTT write failed: ${err.message}`))
					}
				})
				.run()
		}),
		{ videoId: meta.videoId, jobId: meta.jobId, purpose: 'sprite' }
	)
}

export default {
	generateSpriteSheet,
	SPRITE_TILE_WIDTH,
	SPRITE_TILE_HEIGHT,
	SPRITE_INTERVAL_SECONDS,
	SPRITE_MAX_COLUMNS,
}
