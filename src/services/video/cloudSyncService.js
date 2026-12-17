// Cloud sync orchestration â€” Milestone 3
//
// Runs after hlsService.js finishes the local HLS + poster pipeline for a
// video: pushes the finished output to cloud object storage, swaps the
// Video doc's local /uploads URLs for CDN URLs, then cleans up the local
// staging directories.
//
// Path construction intentionally mirrors HLS_ROOT_DIR / POSTER_ROOT_DIR
// from hlsService.js / posterService.js rather than importing them, to
// avoid a circular import (hlsService.js calls into this module once its
// own local pipeline succeeds).

import path from 'path'
import { fileURLToPath } from 'url'

import { updateVideoFields, getVideoById } from '../../repositories/videoRepository.js'
import { uploadDirectoryToStorage } from './storageService.js'
import { cleanupStagingFiles } from '../../utils/cleanup.js'
import { isS3Configured } from '../../config/s3Client.js'
import { CDN_BASE_URL } from '../../config/env.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// src/services/video -> src -> VECTOR-server -> uploads/hls | uploads/posters
const HLS_ROOT_DIR = path.join(__dirname, '..', '..', '..', 'uploads', 'hls')
const POSTER_ROOT_DIR = path.join(__dirname, '..', '..', '..', 'uploads', 'posters')

const POSTER_FILENAMES = ['default', 'frame_25', 'frame_50', 'frame_75']

/**
 * Uploads the finished uploads/hls/[videoId] and uploads/posters/[videoId]
 * output for one video to cloud storage, repoints the Video doc's URL
 * fields at the CDN, and deletes the now-redundant local directories.
 *
 * No-ops (and leaves the video serving off local /uploads) if S3 isn't
 * configured yet, so cloud sync is safe to enable incrementally.
 *
 * @param {string} videoId
 */
export const syncVideoToCloud = async (videoId) => {
	if (!isS3Configured() || !CDN_BASE_URL) {
		console.warn(
			`[cloudSync] Skipping cloud sync for video ${videoId} - S3_* / CDN_BASE_URL env vars are not fully configured.`
		)
		return null
	}

	const hlsDir = path.join(HLS_ROOT_DIR, String(videoId))
	const postersDir = path.join(POSTER_ROOT_DIR, String(videoId))
	const cloudPrefix = `videos/${videoId}`
	const hlsCdnBase = `${CDN_BASE_URL}/${cloudPrefix}/hls`
	const postersCdnBase = `${CDN_BASE_URL}/${cloudPrefix}/posters`

	try {
		// PostgreSQL is authoritative: flip to 'syncing' BEFORE the first object is
		// pushed so the UI never claims FFmpeg processing while R2 upload runs.
		// (Best-effort: a failed stage write must not abort the sync itself.)
		await updateVideoFields(videoId, { processingStage: 'syncing' }).catch(
			(dbErr) => console.error(`[cloudSync] Failed to set syncing stage for ${videoId}:`, dbErr)
		)

		await uploadDirectoryToStorage(hlsDir, `${cloudPrefix}/hls`)
		await uploadDirectoryToStorage(postersDir, `${cloudPrefix}/posters`)

		const existingVideo = await getVideoById(videoId)
		if (!existingVideo) {
			console.warn(
				`[cloudSync] Video ${videoId} no longer exists - skipping DB sync, leaving local files in place.`
			)
			return null
		}

		// Re-map whichever poster filenames the pipeline actually produced
		// (falls back to the standard four if generatedThumbnails is empty).
		const generatedThumbnails = (
			existingVideo.generatedThumbnails?.length
				? existingVideo.generatedThumbnails.map((localUrl) => path.basename(localUrl))
				: POSTER_FILENAMES.map((name) => `${name}.jpg`)
		).map((filename) => `${postersCdnBase}/${filename}`)

		// Thumbnail kind decides which URL wins after sync:
	//   'generated' â†’ the generated default poster (existing behavior)
	//   'composite' â†’ the portrait 3-frame composite uploaded with the
	//                 posters directory (composite.jpg rides the dir walk)
	//   'custom'    â†’ whatever admin-assigned URL is on the doc â€” never
	//                 overwritten by sync
	// Legacy docs without thumbnailKind behave exactly as before.
	const thumbnailKind = existingVideo.thumbnailKind || 'generated'
	let thumbnailUrl
	if (thumbnailKind === 'custom') {
		thumbnailUrl = existingVideo.thumbnailUrl || `${postersCdnBase}/default.jpg`
	} else if (thumbnailKind === 'composite') {
		thumbnailUrl = `${postersCdnBase}/composite.jpg`
	} else {
		thumbnailUrl = `${postersCdnBase}/default.jpg`
	}

	const updatedVideo = await updateVideoFields(videoId, {
		hlsMasterUrl: `${hlsCdnBase}/master.m3u8`, thumbnailUrl, generatedThumbnails,
		spriteSheetUrl: `${hlsCdnBase}/sprite.jpg`, vttUrl: `${hlsCdnBase}/thumbnails.vtt`,
	})

		// All objects uploaded and the Video's URLs are repointed at the CDN â€”
		// only NOW may the UI claim "synced". When cloud sync is disabled the
		// early-return above leaves the stage at 'processed', which stays the
		// terminal UI state â€” no fabricated cloud-upload success.
		await updateVideoFields(videoId, { processingStage: 'synced' }).catch(
			(dbErr) => console.error(`[cloudSync] Failed to set synced stage for ${videoId}:`, dbErr)
		)

		cleanupStagingFiles([hlsDir, postersDir])

		return updatedVideo
	} catch (error) {
		console.error(`[cloudSync] Failed to sync video ${videoId} to cloud storage:`, error)
		throw error
	}
}

export default { syncVideoToCloud }

