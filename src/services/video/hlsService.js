// HLS Transcoding Pipeline (Milestone 2)
// - Probes the raw upload to find its native resolution/duration
// - Picks every rung of RESOLUTION_LADDER that is <= the source resolution
//   (VECTOR raw uploads top out at 720p, so we only ever scale down â€”
//   never upscale to a rendition bigger than the source)
// - Transcodes each rung to its own HLS variant playlist + .ts segments
// - Builds a master.m3u8 aggregating the variants
// - Delegates poster/thumbnail capture to posterService.js
// - Updates the Video document's status as the pipeline progresses
// - Milestone 3: once local processing succeeds, hands off to
//   cloudSyncService.js to push everything to R2/S3 and swap the Video
//   doc's URLs over to the CDN

import fs from 'fs'
import os from 'node:os'
import path from 'path'
import { fileURLToPath } from 'url'
import ffmpeg from 'fluent-ffmpeg'
import ffmpegPath from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'

import { updateVideoFields, getVideoById } from '../../repositories/videoRepository.js'
import { extractKeyframes, POSTER_ROOT_DIR } from './posterService.js'
import { generateSpriteSheet } from './spriteService.js'
import { classifyOrientation, generatePortraitComposite, PORTRAIT_COMPOSITE_FILENAME } from './posterCompositeService.js'
import { syncVideoToCloud } from './cloudSyncService.js'
import { logFfmpegExit, registerFfmpegProcess, updateFfmpegProcess, logContainerMemory, sampleFfmpegResources } from '../../utils/diagnosticLogger.js'
import { getLimiter } from '../../utils/ffmpegConcurrencyLimiter.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

ffmpeg.setFfmpegPath(ffmpegPath)
ffmpeg.setFfprobePath(ffprobeStatic.path)

// src/services/video -> src -> VECTOR-server -> uploads/hls
export const HLS_ROOT_DIR = path.join(__dirname, '..', '..', '..', 'uploads', 'hls')

fs.mkdirSync(HLS_ROOT_DIR, { recursive: true })

// VECTOR's largest accepted source resolution is 720p, so the ladder starts
// there and steps down. Bitrates are conservative defaults for x264 â€”
// tune per bandwidth/quality requirements later.
export const RESOLUTION_LADDER = [
	{ name: '720p', height: 720, bitrateKbps: 2800 },
	{ name: '480p', height: 480, bitrateKbps: 1400 },
	{ name: '360p', height: 360, bitrateKbps: 800 },
	{ name: '240p', height: 240, bitrateKbps: 400 },
	{ name: '144p', height: 144, bitrateKbps: 200 },
]

const HLS_SEGMENT_SECONDS = 6
const ACTIVE_FFMPEG_PIDS = new Set()
const runningResourceMonitors = new Map()

const logResourceSnapshot = (videoId, jobId, phase = 'processing') => {
	const mem = process.memoryUsage()
	const cpu = os.cpus() || []
	console.log(
		`[RESOURCE] HLS video=${videoId} job=${jobId} pid=${process.pid} rssMB=${(mem.rss / 1024 / 1024).toFixed(1)} heapUsedMB=${(mem.heapUsed / 1024 / 1024).toFixed(1)} heapTotalMB=${(mem.heapTotal / 1024 / 1024).toFixed(1)} externalMB=${(mem.external / 1024 / 1024).toFixed(1)} systemFreeMB=${(os.freemem() / 1024 / 1024).toFixed(1)} systemTotalMB=${(os.totalmem() / 1024 / 1024).toFixed(1)} cpuModel=${cpu[0]?.model || 'unknown'} cpuCores=${cpu.length || 0} ffmpegPids=${[...ACTIVE_FFMPEG_PIDS].join(',') || 'none'} timestamp=${new Date().toISOString()} phase=${phase}`
	)

	// Add container-level memory diagnostics (cgroup-aware) and per-FFmpeg sampling.
	try {
		logContainerMemory({ videoId, jobId, phase })
	} catch (err) {
		// never crash monitoring
	}

	// Sample ffmpeg resources asynchronously (do not block main thread)
	sampleFfmpegResources({ videoId, jobId, phase }).catch(() => {})
}

const startResourceMonitor = (videoId, jobId) => {
	if (runningResourceMonitors.has(jobId)) return
	const timer = setInterval(() => {
		logResourceSnapshot(videoId, jobId, 'processing')
	}, 15000)
	timer.unref?.()
	runningResourceMonitors.set(jobId, timer)
}

const stopResourceMonitor = (jobId) => {
	const timer = runningResourceMonitors.get(jobId)
	if (timer) {
		clearInterval(timer)
		runningResourceMonitors.delete(jobId)
	}
}

// Ensures ffmpeg's scaled width stays even (required by most H.264 profiles)
const evenify = (value) => {
	const rounded = Math.round(value)
	return rounded % 2 === 0 ? rounded : rounded - 1
}

/**
 * Reads duration + native width/height off the raw upload with ffprobe.
 */
export const probeVideo = (filePath) => new Promise((resolve, reject) => {
	const startTs = Date.now()
	ffmpeg.ffprobe(filePath, (err, metadata) => {
		const elapsed = Date.now() - startTs
		if (err) return reject(new Error(`ffprobe failed: ${err.message}`))

		const videoStream = (metadata.streams || []).find((s) => s.codec_type === 'video')
		const audioStream = (metadata.streams || []).find((s) => s.codec_type === 'audio')
		if (!videoStream) return reject(new Error('No video stream found in uploaded file'))

		const duration = Number(metadata.format?.duration) || 0
		const width = videoStream.width
		const height = videoStream.height
		const vcodec = videoStream.codec_name || null
		const acodec = audioStream?.codec_name || null
		const frameRate = (videoStream.avg_frame_rate || videoStream.r_frame_rate) || null

		console.log(`[HLS][ffprobe] file=${filePath} duration=${duration} width=${width} height=${height} vcodec=${vcodec} acodec=${acodec} frameRate=${frameRate} elapsedMs=${elapsed}`)

		resolve({
			duration,
			width,
			height,
			videoCodec: vcodec,
			audioCodec: acodec,
			frameRate,
		})
	})
})

/**
 * Returns every ladder rung whose height is <= the source height, so we
 * never upscale. Always returns at least one rung (the smallest) even if
 * the source is tinier than our floor, so a rendition always exists.
 */
export const selectResolutions = (sourceHeight) => {
	const eligible = RESOLUTION_LADDER.filter((rung) => rung.height <= sourceHeight)
	return eligible.length ? eligible : [RESOLUTION_LADDER[RESOLUTION_LADDER.length - 1]]
}

/**
 * Transcodes one HLS variant (playlist + segments) for a single ladder rung.
 * Queued through the FFmpeg concurrency limiter to ensure only 1 transcode
 * runs at a time, preventing simultaneous processes from exhausting memory.
 */
const transcodeVariant = (rawFilePath, outputDir, rung, sourceWidth, sourceHeight, meta = {}) => {
	const targetWidth = evenify((sourceWidth / sourceHeight) * rung.height)
	const playlistPath = path.join(outputDir, `${rung.name}.m3u8`)
	const segmentPattern = path.join(outputDir, `${rung.name}_%03d.ts`)

	// Wrap FFmpeg transcode in concurrency limiter
	return getLimiter().acquire(
		() => new Promise((resolve, reject) => {
			const cmd = ffmpeg(rawFilePath)
			const opMeta = { operation: `transcode:${rung.name}`, ...meta }
			const startedAt = Date.now()
			let lastProgressLog = -1
			let lastProgressAt = 0
			let expectedExit = false

			cmd
				.videoCodec('libx264')
				.audioCodec('aac')
				.audioBitrate('128k')
				.videoBitrate(rung.bitrateKbps)
				.outputOptions([
					`-vf scale=${targetWidth}:${rung.height}`,
					'-preset veryfast',
					'-sc_threshold 0',
					'-g 48',
					'-hls_time', String(HLS_SEGMENT_SECONDS),
					'-hls_playlist_type vod',
					'-hls_segment_filename', segmentPattern,
					'-start_number 0',
				])
				.output(playlistPath)
				.on('start', (cmdLine) => {
					const pid = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || null
					if (pid) {
						ACTIVE_FFMPEG_PIDS.add(pid)
						registerFfmpegProcess({
							pid,
							parentPid: process.pid,
							purpose: rung.name,
							videoId: meta.videoId || 'unknown',
							jobId: meta.jobId || 'unknown',
							startedAt: Date.now(),
							cmdLine,
						})
					}
					console.log(`[FFMPEG] start op=${opMeta.operation} video=${meta.videoId || 'unknown'} job=${meta.jobId || 'unknown'} rung=${rung.name} pid=${pid} cmd=${cmdLine}`)
					const ffmpegProcess = cmd?.ffmpegProc || cmd?._currentProcess || cmd?._child
					ffmpegProcess?.on('exit', (code, signal) => {
						const pidNumber = Number(ffmpegProcess?.pid ?? pid)
						const elapsed = Date.now() - startedAt
						updateFfmpegProcess(pidNumber, { state: 'stopped', exitCode: code, signal, elapsedMs: elapsed, lastUpdatedAt: Date.now() })
						console.log(`[FFMPEG] exit op=${opMeta.operation} video=${meta.videoId || 'unknown'} job=${meta.jobId || 'unknown'} rung=${rung.name} pid=${pidNumber} code=${code ?? 'none'} signal=${signal ?? 'none'} expected=${expectedExit} elapsedMs=${elapsed} timestamp=${new Date().toISOString()}`)
						if (pidNumber) ACTIVE_FFMPEG_PIDS.delete(pidNumber)
						logFfmpegExit({ pid: pidNumber, purpose: rung.name, videoId: meta.videoId || 'unknown', jobId: meta.jobId || 'unknown', exitCode: code, signal, startedAt, elapsedMs: elapsed, error: null, stderr: null })
					})
					ffmpegProcess?.on('close', (code, signal) => {
						const pidNumber = Number(ffmpegProcess?.pid ?? pid)
						updateFfmpegProcess(pidNumber, { state: 'stopped', exitCode: code, signal, elapsedMs: Date.now() - startedAt, lastUpdatedAt: Date.now() })
						console.log(`[FFMPEG] close op=${opMeta.operation} video=${meta.videoId || 'unknown'} job=${meta.jobId || 'unknown'} rung=${rung.name} pid=${pidNumber} code=${code ?? 'none'} signal=${signal ?? 'none'} expected=${expectedExit} elapsedMs=${Date.now() - startedAt} timestamp=${new Date().toISOString()}`)
					})
					ffmpegProcess?.on('error', (err) => {
						const pidNumber = Number(ffmpegProcess?.pid ?? pid)
						updateFfmpegProcess(pidNumber, { state: 'stopped', error: err?.message || String(err), elapsedMs: Date.now() - startedAt, lastUpdatedAt: Date.now() })
						console.error(`[FFMPEG] child-error op=${opMeta.operation} video=${meta.videoId || 'unknown'} job=${meta.jobId || 'unknown'} rung=${rung.name} pid=${pidNumber} error=${err?.message || String(err)} expected=${expectedExit} timestamp=${new Date().toISOString()}`)
					})
				})
				.on('progress', (progress) => {
					const percentage = Number(progress.percent)
					const now = Date.now()
					if (Number.isFinite(percentage)) {
						const pid = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || null
						if (pid) updateFfmpegProcess(pid, { progress: `${percentage}%`, elapsedMs: Date.now() - startedAt, lastUpdatedAt: now })
					}
					if (Number.isFinite(percentage) && (percentage >= lastProgressLog + 10 || now - lastProgressAt >= 15000 || percentage >= 95)) {
						console.log(`[FFMPEG] progress op=${opMeta.operation} video=${meta.videoId || 'unknown'} job=${meta.jobId || 'unknown'} rung=${rung.name} timemark=${progress.timemark || 'unknown'} percent=${percentage}% fps=${progress.currentFps || 'unknown'} frames=${progress.frames || 'unknown'} timestamp=${new Date().toISOString()}`)
						lastProgressLog = percentage
						lastProgressAt = now
					}
				})
				.on('error', (err, stdout, stderr) => {
					const elapsed = Date.now() - startedAt
					const pidValue = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || 'unknown'
					const stderrText = stderr ? String(stderr).slice(0, 400) : 'none'
					if (pidValue !== 'unknown') updateFfmpegProcess(Number(pidValue), { state: 'stopped', error: err?.message || String(err), stderr: stderrText, exitCode: null, signal: null, elapsedMs: elapsed, lastUpdatedAt: Date.now() })
					console.error(`[FFMPEG] error op=${opMeta.operation} video=${meta.videoId || 'unknown'} job=${meta.jobId || 'unknown'} rung=${rung.name} elapsedMs=${elapsed} pid=${pidValue} error=${err.message} stderr=${stderrText}`)
					expectedExit = false
					reject(new Error(`Transcoding ${rung.name} failed: ${err.message}`))
				})
				.on('end', () => {
					const elapsed = Date.now() - startedAt
					expectedExit = true
					const pidValue = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || null
					if (pidValue) updateFfmpegProcess(Number(pidValue), { state: 'stopped', exitCode: 0, signal: null, elapsedMs: elapsed, progress: '100%', lastUpdatedAt: Date.now() })
					console.log(`[FFMPEG] end op=${opMeta.operation} video=${meta.videoId || 'unknown'} job=${meta.jobId || 'unknown'} rung=${rung.name} pid=${pidValue || 'unknown'} elapsedMs=${elapsed} expected=true timestamp=${new Date().toISOString()}`)
					resolve({ ...rung, width: targetWidth, playlist: `${rung.name}.m3u8` })
				})
				.run()
		}),
		{ videoId: meta.videoId, jobId: meta.jobId, purpose: rung.name }
	)
}

/**
 * Writes the master playlist referencing every successfully-transcoded
 * variant, sorted highest bandwidth first (the common HLS convention).
 */
const writeMasterPlaylist = (outputDir, variants) => {
	const sorted = [...variants].sort((a, b) => b.bitrateKbps - a.bitrateKbps)

	const lines = ['#EXTM3U', '#EXT-X-VERSION:3']
	for (const variant of sorted) {
		lines.push(
			`#EXT-X-STREAM-INF:BANDWIDTH=${variant.bitrateKbps * 1000},RESOLUTION=${variant.width}x${variant.height}`
		)
		lines.push(variant.playlist)
	}

	fs.writeFileSync(path.join(outputDir, 'master.m3u8'), lines.join('\n') + '\n')
}

/**
 * Full Milestone 2 pipeline for one video. Fire-and-forget from the
 * controller/service that handled the initial upload â€” this function
 * owns its own error handling and always leaves the Video doc in either
 * "ready" or "failed" status when it's done.
 *
 * @param {string} videoId
 * @param {string} rawFilePath
 */
export const processHLS = async (videoId, rawFilePath, options = {}) => {
	const opStarted = Date.now()
	const jobId = options.jobId || 'unknown'
	console.log(`[HLS] Processing started video=${videoId} job=${jobId}`)
	startResourceMonitor(videoId, jobId)
	const outputDir = path.join(HLS_ROOT_DIR, String(videoId))
	const postersDir = path.join(POSTER_ROOT_DIR, String(videoId))
	const { onProgress } = options

	const persistProgress = async (percentage) => {
		const safeProgress = Math.min(100, Math.max(0, Number(percentage) || 0))
		if (typeof onProgress === 'function') {
			await onProgress(safeProgress)
		}
		await updateVideoFields(videoId, { processingProgress: safeProgress })
	}

	try {
		// Idempotent retries: wipe any partial output a previous attempt may
		// have left behind, so a retried job can never mix old + new segments,
		// serve a stale master.m3u8, or keep orphan poster frames around.
		fs.rmSync(outputDir, { recursive: true, force: true })
		fs.rmSync(postersDir, { recursive: true, force: true })
		fs.mkdirSync(outputDir, { recursive: true })
		await persistProgress(0)

		const probeStart = Date.now()
		const probeInfo = await probeVideo(rawFilePath)
		const { duration, width, height, videoCodec, audioCodec, frameRate } = probeInfo
		// Two-way production classification (aspectRatio >= 1.5 â†’ landscape).
		// Persisted so the admin UI and the composite-regeneration endpoint can
		// branch without re-probing the raw file.
		const orientation = classifyOrientation(width, height)
		console.log(`[HLS] probe completed video=${videoId} job=${jobId} duration=${duration} width=${width} height=${height} orientation=${orientation} videoCodec=${videoCodec} audioCodec=${audioCodec} frameRate=${frameRate} probeMs=${Date.now()-probeStart}`)
		const rungs = selectResolutions(height)
		console.log(`[HLS] resolution selection completed video=${videoId} job=${jobId} selected=${rungs.map((r)=>r.name).join(',')}`)

		console.log(`[HLS] poster extraction started video=${videoId} job=${jobId}`)
		const keyframesPromise = extractKeyframes(videoId, rawFilePath, duration, { videoId, jobId, sourceWidth: width, sourceHeight: height })
		console.log(`[HLS] sprite generation started video=${videoId} job=${jobId}`)
		const spritePromise = generateSpriteSheet(videoId, rawFilePath, duration, outputDir, { videoId, jobId })

		// Portrait (narrow) sources additionally get a 3-frame 16:9 composite
		// poster built from DEDICATED full-aspect source frames (never the
		// pre-cropped poster JPGs). Landscape videos skip this entirely â€” the
		// existing poster workflow is untouched. Composite failure degrades
		// gracefully: the video still completes with a normal generated
		// default poster (thumbnailKind stays 'generated') and an admin can
		// regenerate via POST /admin/videos/:id/thumbnail/composite.
		const compositePromise = orientation === 'portrait'
			? generatePortraitComposite(videoId, rawFilePath, postersDir, {
				duration,
				sourceHeight: height,
				meta: { videoId, jobId },
			}).catch((compositeErr) => {
				console.error(`[HLS] portrait composite generation failed (falling back to generated poster) video=${videoId} job=${jobId}:`, compositeErr)
				return null
			})
			: Promise.resolve(null)

		const completedVariants = []
		for (const rung of rungs) {
			// eslint-disable-next-line no-await-in-loop
			const result = await transcodeVariant(rawFilePath, outputDir, rung, width, height, { videoId, jobId })
			completedVariants.push(result)
			const progress = Math.round((completedVariants.length / rungs.length) * 90)
			// eslint-disable-next-line no-await-in-loop
			await persistProgress(progress)
		}

		if (!completedVariants.length) {
			throw new Error('No renditions were produced')
		}

		writeMasterPlaylist(outputDir, completedVariants)

		// The resolution ladder is done â€” what remains is the poster/sprite/VTT
		// work that was forked alongside it (joined by the Promise.all below).
		// Surface the dedicated UI stage exactly when this phase is what's left.
		await updateVideoFields(videoId, { processingStage: 'generating_thumbnails' }).catch((dbErr) =>
			console.error('[HLS] Failed to persist generating_thumbnails stage:', dbErr)
		)

		const keyframeStart = Date.now()
		const [keyframes, sprite, composite] = await Promise.all([keyframesPromise, spritePromise, compositePromise])
		console.log(`[HLS] poster extraction completed video=${videoId} job=${jobId} elapsedMs=${Date.now()-keyframeStart}`)
		await persistProgress(95)

		const thumbnailKind = composite ? 'composite' : 'generated'
		await updateVideoFields(videoId, {
					status: 'ready',
					hlsMasterUrl: `/uploads/hls/${videoId}/master.m3u8`,
					// Portrait videos: the composite IS the card thumbnail; the
					// four generated posters stay in generatedThumbnails only.
					thumbnailUrl: composite
						? `/uploads/posters/${videoId}/${PORTRAIT_COMPOSITE_FILENAME}`
						: keyframes.posterUrl,
					thumbnailKind,
					...(composite ? { compositeConfig: composite.compositeConfig } : {}),
					generatedThumbnails: keyframes.thumbnails.map((t) => t.url),
					mediaWidth: width,
					mediaHeight: height,
					orientation,
					spriteSheetUrl: sprite.spriteUrl,
					vttUrl: sprite.vttUrl,
					duration,
					resolutionsAvailable: completedVariants.map((v) => v.name),
					processingProgress: 100,
					processingError: '',
					processingStage: 'processed',
				})
		await persistProgress(100)

		console.log(`[HLS] cloud sync started video=${videoId} job=${jobId}`)
		const cloudStart = Date.now()
		await syncVideoToCloud(videoId)
		console.log(`[HLS] cloud sync completed video=${videoId} job=${jobId} elapsedMs=${Date.now()-cloudStart}`)

		// Raw-file deletion is dangerous in containerized environments because
		// the local filesystem is ephemeral. Only delete the local raw file if
		// the deployment explicitly opts in via DELETE_LOCAL_RAW_AFTER_PROCESSING
		// AND a durable raw copy exists in cloud storage (S3/R2). By default we
		// keep the raw file locally to preserve recoverability.
		try {
			if (process.env.DELETE_LOCAL_RAW_AFTER_PROCESSING === 'true') {
				const { isS3Configured } = await import('../../config/s3Client.js')
				if (isS3Configured()) {
					try {
						// Verify the durable object for THIS video exists before deleting
						const existingVideo = await getVideoById(videoId)
						const durableKey = existingVideo?.rawFileUrl || null
						if (!durableKey) {
							console.warn(`[HLS] Skipping raw deletion video=${videoId} job=${jobId} - no durable rawFileUrl recorded`)
						} else {
							const { existsInStorage } = await import('./storageService.js')
							const exists = await existsInStorage(durableKey)
							if (exists) {
								fs.unlink(rawFilePath, (err) => {
									if (err) console.error(`[HLS] Failed to clean up raw file ${rawFilePath}:`, err.message)
									else console.log(`[HLS] raw-file deleted video=${videoId} job=${jobId} path=${rawFilePath} durableKey=${durableKey}`)
								})
							} else {
								console.warn(`[HLS] Skipping raw deletion video=${videoId} job=${jobId} - durable key missing in storage key=${durableKey}`)
							}
						}
					} catch (err) {
						console.error('[HLS] raw-file deletion verification error:', err)
					}
				}
			}
		} catch (err) {
			console.error('[HLS] raw-file deletion guard error:', err)
		}
		console.log(`[HLS] Processing completed video=${videoId} job=${jobId} totalMs=${Date.now()-opStarted}`)
	} catch (error) {
		const processingError = error instanceof Error ? error : new Error(String(error))
		console.error(`[HLS] Pipeline failed for video ${videoId}:`, processingError)
		await updateVideoFields(videoId, { status: 'failed', processingError: processingError.message, processingStage: 'failed' }).catch((dbErr) => console.error('[HLS] Failed to persist failure status:', dbErr))
		throw processingError
	} finally {
		stopResourceMonitor(jobId)
		console.log(`[RESOURCE] HLS resource monitoring stopped video=${videoId} job=${jobId} timestamp=${new Date().toISOString()}`)
	}
}

export default { processHLS, probeVideo, selectResolutions, RESOLUTION_LADDER }

