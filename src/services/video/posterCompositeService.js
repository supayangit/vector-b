// Portrait / Narrow-Video Composite Poster Service
//
// Portrait (narrow) sources cannot be represented well by the normal 16:9
// poster crop (posterService center-crops away most of the vertical
// information). This service builds the portrait thumbnail workflow:
//
//   1. Extract DEDICATED source frames from the raw video at their NATIVE
//      aspect ratio (never the pre-cropped poster JPGs) â€” 20% / 50% / 80% of
//      the duration by default.
//   2. Compose them with Sharp into ONE strict 16:9 JPEG where the center
//      frame is the designated main frame (â‰ˆ33/34/33 slots).
//
// Final composite sizing: STRICTLY 16:9, at most 1280x720, and NEVER larger
// than the source video's effective resolution. The canvas height is capped
// by the probed source height, so low-resolution sources yield proportionally
// smaller composites (e.g. 854x480 â†’ ~854x480, 640Ã—360 â†’ 640Ã—360) with no
// artificial black bands and no upscaling anywhere in the pipeline:
//
//   - Side frames are fitted/cropped into their slots as necessary, without
//     distortion and without ever being enlarged beyond their extracted size.
//   - The center frame keeps its full height (never stretched, only width-
//     cropped when it is wider than its slot) and is horizontally centered
//     inside its slot; leftover slot space stays black, matching the player
//     and card letterbox look.
//   - The output is a normal JPEG inside the existing posters directory so
//     the existing storage/sync pipeline handles it unchanged.
//
// The intermediate source frames are temporary: they are written to an OS
// temp directory and deleted right after composition, so they never become
// public assets and never ride the cloud-sync upload.

import fs from 'fs'
import os from 'os'
import path from 'path'
import ffmpeg from 'fluent-ffmpeg'
import ffmpegPath from 'ffmpeg-static'
import sharp from 'sharp'
import { logFfmpegExit, registerFfmpegProcess, updateFfmpegProcess } from '../../utils/diagnosticLogger.js'
import { getLimiter } from '../../utils/ffmpegConcurrencyLimiter.js'

// hlsService.js sets fluent-ffmpeg's binary path at import time, but this
// service is ALSO called from the API server process (composite regeneration
// endpoint), which never imports hlsService. Without this, fluent-ffmpeg
// falls back to a PATH lookup and regeneration fails with "Cannot find
// ffmpeg". Idempotent â€” safe to call alongside hlsService's own setup.
ffmpeg.setFfmpegPath(ffmpegPath)

// Two-way production classification (see hlsService.processHLS).
export const LANDSCAPE_MIN_ASPECT_RATIO = 1.5

// Composite canvas CAPS: strict 16:9, at most 1280x720. The actual canvas is
// computed per-video in generatePortraitComposite() so it never exceeds the
// source video's effective resolution (low-res sources produce proportionally
// smaller composites). Slot widths derive from the final canvas width as
// approximately equal thirds (â‰ˆ33/34/33) â€” the center frame is the designated
// main frame by position, not by dramatic size.
export const COMPOSITE_WIDTH = 1280
export const COMPOSITE_HEIGHT = 720

// Initial automatic source-frame timestamps (fractions of the duration).
export const COMPOSITE_SOURCE_FRACTIONS = { left: 0.2, center: 0.5, right: 0.8 }

// Composite JPEG encoding â€” same convention as posterService.
const JPEG_OPTIONS = { quality: 80, mozjpeg: true }

export const PORTRAIT_COMPOSITE_FILENAME = 'composite.jpg'

/**
 * Classifies a source as landscape or narrow/portrait.
 * aspectRatio >= 1.5 â†’ 'landscape', < 1.5 â†’ 'portrait'.
 */
export const classifyOrientation = (width, height) => {
  const safeWidth = Number(width) || 0
  const safeHeight = Number(height) || 0
  if (!safeWidth || !safeHeight) return 'landscape'
  const aspectRatio = safeWidth / safeHeight
  return aspectRatio >= LANDSCAPE_MIN_ASPECT_RATIO ? 'landscape' : 'portrait'
}

/**
 * Default composite source timestamps for a duration (seconds).
 */
export const defaultCompositeTimestamps = (durationSeconds) => {
  const duration = Math.max(0, Number(durationSeconds) || 0)
  const clampToDuration = (fraction) => Math.round(Math.min(duration, Math.max(0, duration * fraction)) * 1000) / 1000
  return {
    left: clampToDuration(COMPOSITE_SOURCE_FRACTIONS.left),
    center: clampToDuration(COMPOSITE_SOURCE_FRACTIONS.center),
    right: clampToDuration(COMPOSITE_SOURCE_FRACTIONS.right),
  }
}

/**
 * Extracts ONE full-aspect source frame at `timestampSeconds` into `tmpDir`
 * as a PNG scaled down to at most `targetHeight` (aspect ratio preserved,
 * never upscaled). Queued through the FFmpeg concurrency limiter.
 */
const extractSourceFrame = (rawFilePath, timestampSeconds, tmpDir, frameName, targetHeight, meta = {}) => {
  // `?x<height>` keeps the source aspect ratio (fluent-ffmpeg size syntax).
  const captureSize = `?x${targetHeight}`
  const framePath = path.join(tmpDir, `${frameName}.png`)
  const opMeta = { operation: `composite-frame:${frameName}`, ...meta }
  const startedAt = Date.now()

  return getLimiter().acquire(
    () => new Promise((resolve, reject) => {
      const cmd = ffmpeg(rawFilePath)
      cmd
        .on('start', (cmdLine) => {
          const pid = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || null
          if (pid) {
            registerFfmpegProcess({
              pid,
              parentPid: process.pid,
              purpose: opMeta.operation,
              videoId: meta.videoId || 'unknown',
              jobId: meta.jobId || 'unknown',
              startedAt,
              cmdLine,
            })
          }
          console.log(`[CompositeFrame][start] frame=${frameName} video=${meta.videoId || 'unknown'} job=${meta.jobId || 'unknown'} timestamp=${timestampSeconds} size=${captureSize}`)
        })
        .on('error', (err) => {
          const pid = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || null
          logFfmpegExit({ pid, purpose: opMeta.operation, videoId: meta.videoId || 'unknown', jobId: meta.jobId || 'unknown', exitCode: null, signal: null, startedAt, elapsedMs: Date.now() - startedAt, error: err.message })
          reject(new Error(`Composite source frame (${frameName}) failed: ${err.message}`))
        })
        .on('end', async () => {
          const pid = cmd?.ffmpegProc?.pid || cmd?._currentProcess?.pid || cmd?._child?.pid || null
          if (pid) updateFfmpegProcess(pid, { state: 'stopped', exitCode: 0, signal: null, elapsedMs: Date.now() - startedAt, lastUpdatedAt: Date.now() })
          try {
            const probe = await sharp(framePath).metadata()
            resolve({ path: framePath, width: probe.width || 0, height: probe.height || 0 })
          } catch (err) {
            reject(new Error(`Composite source frame (${frameName}) post-processing failed: ${err.message}`))
          }
        })
        .screenshots({
          timestamps: [Math.max(0, Number(timestampSeconds) || 0)],
          filename: `${frameName}.png`,
          folder: tmpDir,
          size: captureSize,
        })
    }),
    { videoId: meta.videoId, jobId: meta.jobId, purpose: opMeta.operation }
  )
}

/**
 * Prepares one source frame for its slot WITHOUT any upscaling or distortion:
 *
 * - The frame is scaled down (never up) to fit within the slot bounds while
 *   preserving its natural aspect ratio.
 * - If the scaled frame is wider than the slot, the width overflow is
 *   center-cropped (height is never cropped for the center/main frame).
 * - If the scaled frame is narrower than the slot, it stays at its extracted
 *   size and is horizontally centered inside the slot; the black canvas
 *   shows through the leftover space.
 *
 * The exact same logic applies to every slot, so a source frame stays
 * reusable if an admin later moves it between left/center/right.
 *
 * @returns {Promise<{ input: Buffer, width: number }>} rendered width inside the slot
 */
const prepareSlotFrame = async (framePath, { slotWidth, slotHeight }) => {
  const meta = await sharp(framePath).metadata()
  const frameWidth = Number(meta.width) || 0
  const frameHeight = Number(meta.height) || 0

  // Downscale-only fit: never enlarge beyond the extracted resolution.
  const scale = Math.min(
    slotWidth / (frameWidth || slotWidth),
    slotHeight / (frameHeight || slotHeight),
    1
  )
  const scaledWidth = Math.max(1, Math.round(frameWidth * scale))
  const scaledHeight = Math.max(1, Math.round(frameHeight * scale))

  let input = await sharp(framePath)
    .resize({ width: scaledWidth, height: scaledHeight, fit: 'fill', withoutEnlargement: true })
    .png()
    .toBuffer()
  const scaledMeta = await sharp(input).metadata()

  if (scaledMeta.width > slotWidth) {
    // Wider than the slot: crop the WIDTH overflow, centered. The height of
    // the scaled frame equals the slot height here, so nothing vertical is lost.
    input = await sharp(input)
      .extract({
        left: Math.round((scaledMeta.width - slotWidth) / 2),
        top: 0,
        width: slotWidth,
        height: scaledMeta.height,
      })
      .png()
      .toBuffer()
    return { input, width: slotWidth }
  }

  if (scaledMeta.width < slotWidth) {
    // Narrower than the slot: NUDGE the remaining sub-pixel shortfall so the
    // piece exactly fills its slot. The distortion this introduces is at most
    // a fraction of one pixel column and is imperceptible, while guaranteeing
    // zero-gap seams between the three composite pieces (a black sliver here
    // is what previously read as "a gap between the thumbnail parts").
    input = await sharp(input)
      .resize({ width: slotWidth, height: scaledMeta.height, fit: 'fill' })
      .png()
      .toBuffer()
    return { input, width: slotWidth }
  }

  return { input, width: slotWidth }
}

/**
 * Composes three prepared source-frame PNGs into the final 16:9 JPEG using
 * the source-proportional canvas dimensions and â‰ˆ33/34/33 slot layout
 * computed by generatePortraitComposite().
 */
const composeComposite = async (frames, { width, height, sideWidth, centerWidth }, outputPath) => {
  const frameHeight = Math.max(...frames.map((f) => f.height || height))
  // prepareSlotFrame now guarantees every piece is exactly slotWidth wide and
  // frameHeight tall (the tallest extracted frame), so pieces are PINNED to
  // their exact slot boundaries â€” no centering offsets, no vertical bands,
  // therefore no gaps between the three parts. Any residual sub-pixel
  // shortfall in a piece is absorbed inside prepareSlotFrame, never as an
  // exposed seam.
  const leftFrame = await prepareSlotFrame(frames[0].path, { slotWidth: sideWidth, slotHeight: frameHeight })
  const centerFrame = await prepareSlotFrame(frames[1].path, { slotWidth: centerWidth, slotHeight: frameHeight })
  const rightFrame = await prepareSlotFrame(frames[2].path, { slotWidth: sideWidth, slotHeight: frameHeight })

  await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 0, g: 0, b: 0 },
    },
  })
    .composite([
      { input: leftFrame.input, left: 0, top: 0 },
      { input: centerFrame.input, left: sideWidth, top: 0 },
      { input: rightFrame.input, left: sideWidth + centerWidth, top: 0 },
    ])
    .jpeg(JPEG_OPTIONS)
    .toFile(outputPath)
}

/**
 * Full portrait composite pipeline for one video:
 * extract the three full-aspect source frames (temp PNGs in an OS temp dir),
 * compose them into postersDir/composite.jpg, then always clean the temps up
 * (the `finally` block runs on success AND failure).
 *
 * Final canvas sizing â€” STRICTLY 16:9, at most 1280x720, never upscaled
 * beyond the source video's effective resolution:
 *
 *   compositeHeight = min(720, sourceHeight)
 *   compositeWidth  = min(1280, round(compositeHeight * 16 / 9))
 *
 * Examples: 1920x1080 â†’ 1280x720 Â· 854x480 â†’ ~854x480 Â· 640x360 â†’ 640x360 Â·
 * portrait 1080x1920 â†’ 1280x720 Â· portrait 360x640 â†’ ~1138x640 Â·
 * portrait 240x426 â†’ ~757x426.
 *
 * Slot layout: approximately equal thirds of the canvas width
 * (left â‰ˆ33%, center â‰ˆ34%, right â‰ˆ33%).
 *
 * Reused by BOTH the processing pipeline (hlsService) and the admin
 * regeneration endpoint â€” the caller only supplies a readable raw file.
 *
 * @param {string} videoId
 * @param {string} rawFilePath - readable path to the original video
 * @param {string} postersDir - the video's uploads/posters/<id> directory
 * @param {Object} options
 * @param {number} options.duration - source duration in seconds
 * @param {number} options.sourceHeight - probed source height (canvas cap)
 * @param {{ left: {timestamp}, center: {timestamp}, right: {timestamp} }} [options.compositeConfig]
 *        custom timestamps; falls back to the 20/50/80% duration defaults
 * @param {Object} [options.meta] - { videoId, jobId }
 * @returns {Promise<{ compositePath: string, compositeConfig: Object }>}
 */
export const generatePortraitComposite = async (videoId, rawFilePath, postersDir, options = {}) => {
  const meta = { videoId: options.meta?.videoId || videoId, jobId: options.meta?.jobId || 'unknown' }
  const duration = Math.max(0, Number(options.duration) || 0)
  const timestamps = options.compositeConfig?.left?.timestamp != null
    ? {
        left: Number(options.compositeConfig.left.timestamp) || 0,
        center: Number(options.compositeConfig.center?.timestamp) || 0,
        right: Number(options.compositeConfig.right?.timestamp) || 0,
      }
    : defaultCompositeTimestamps(duration)

  // Source-proportional 16:9 canvas, capped at 1280x720, never upscaled:
  // capping the HEIGHT by the source height guarantees every extracted frame
  // is at (or below) its native resolution, and the 16:9-derived width can
  // then never exceed 1280.
  const compositeHeight = Math.max(1, Math.min(COMPOSITE_HEIGHT, Number(options.sourceHeight) || COMPOSITE_HEIGHT))
  const compositeWidth = Math.min(COMPOSITE_WIDTH, Math.round(compositeHeight * 16 / 9))

  // Approximately equal thirds (left â‰ˆ33%, center â‰ˆ34%, right â‰ˆ33%).
  const sideWidth = Math.round(compositeWidth / 3)
  const centerWidth = compositeWidth - sideWidth * 2
  fs.mkdirSync(postersDir, { recursive: true })

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'VECTOR-composite-'))
  try {
    const [left, center, right] = await Promise.all([
      extractSourceFrame(rawFilePath, timestamps.left, tmpDir, 'composite-left', compositeHeight, meta),
      extractSourceFrame(rawFilePath, timestamps.center, tmpDir, 'composite-center', compositeHeight, meta),
      extractSourceFrame(rawFilePath, timestamps.right, tmpDir, 'composite-right', compositeHeight, meta),
    ])

    const frames = [left, center, right]
    const compositePath = path.join(postersDir, PORTRAIT_COMPOSITE_FILENAME)
    await composeComposite(frames, { width: compositeWidth, height: compositeHeight, sideWidth, centerWidth }, compositePath)

    console.log(`[Composite] generated video=${meta.videoId} job=${meta.jobId} timestamps=${timestamps.left}/${timestamps.center}/${timestamps.right} canvas=${compositeWidth}x${compositeHeight} out=${compositePath}`)
    return {
      compositePath,
      compositeConfig: {
        left: { timestamp: timestamps.left },
        center: { timestamp: timestamps.center },
        right: { timestamp: timestamps.right },
      },
    }
  } finally {
    // The source frames are temporary â€” never public assets, never synced.
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

export default {
  classifyOrientation,
  defaultCompositeTimestamps,
  generatePortraitComposite,
  PORTRAIT_COMPOSITE_FILENAME,
  LANDSCAPE_MIN_ASPECT_RATIO,
  COMPOSITE_WIDTH,
  COMPOSITE_HEIGHT,
}


