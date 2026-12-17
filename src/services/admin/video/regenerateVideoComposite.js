// Admin portrait-composite thumbnail regeneration.
//
// Regenerates the 3-frame 16:9 composite poster for a portrait/narrow video
// with admin-chosen source timestamps. Uses the shared composite service â€”
// the raw source is resolved through the SAME durable raw-file mechanism the
// transcode worker uses (local uploads/raw file, else download the recorded
// rawFileUrl from R2), so regeneration keeps working after local staging is
// cleaned up. Temporary source frames are always cleaned up by the shared
// service itself.

import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { fileURLToPath } from 'url'
import { getVideoById, updateVideoFields } from '../../../repositories/videoRepository.js'
import { generatePortraitComposite, PORTRAIT_COMPOSITE_FILENAME } from '../../video/posterCompositeService.js'
import { isS3Configured } from '../../../config/s3Client.js'
import { BETTER_AUTH_URL, CDN_BASE_URL } from '../../../config/env.js'
import { deleteStorageObjects, downloadFileFromStorage, uploadFile } from '../../video/storageService.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// services/admin/video â†’ VECTOR-server â†’ uploads/posters (mirrors
// videoCleanupService.js, NOT the cloudSyncService layout â€” this file is
// 4 levels deep under src/).
const POSTERS_ROOT_DIR = path.join(__dirname, '..', '..', '..', '..', 'uploads', 'posters')
const RAW_DIR = path.join(__dirname, '..', '..', '..', '..', 'uploads', 'raw')

const getOwnedPosterKey = (thumbnailUrl, videoId) => {
  if (!CDN_BASE_URL || !thumbnailUrl) return null
  try {
    const cdn = new URL(CDN_BASE_URL)
    const thumbnail = new URL(thumbnailUrl)
    const cdnPath = cdn.pathname.replace(/\/$/, '')
    const ownedPrefix = `${cdnPath}/videos/${videoId}/posters/`
    if (thumbnail.origin !== cdn.origin || !thumbnail.pathname.startsWith(ownedPrefix)) return null
    const filename = thumbnail.pathname.slice(ownedPrefix.length)
    if (!filename || filename.includes('/')) return null
    return `videos/${videoId}/posters/${decodeURIComponent(filename)}`
  } catch {
    return null
  }
}

const asFiniteTimestamp = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) / 1000 : null
}

/**
 * Validates the admin-supplied composite configuration. Every slot must be
 * present with a finite, non-negative timestamp (seconds); the server never
 * accepts arbitrary client URLs.
 * @returns {{ left: {timestamp}, center: {timestamp}, right: {timestamp} } | { error: string }}
 */
export const validateCompositePayload = (body = {}) => {
  const slots = ['left', 'center', 'right']
  const config = {}
  for (const slot of slots) {
    const raw = body?.[slot]
    const timestamp = asFiniteTimestamp(raw?.timestamp)
    if (timestamp == null) {
      return { error: `composite.${slot}.timestamp is required and must be a non-negative number (seconds)` }
    }
    config[slot] = { timestamp }
  }
  return config
}

/**
 * Resolves a readable path to the ORIGINAL raw video for composite
 * regeneration: prefers the local uploads/raw file, otherwise downloads the
 * durable R2 copy (the same key the transcode worker records at upload
 * time). Returns { path, isTemp } so the caller can clean up downloads.
 */
export const resolveRawSource = async (video) => {
  const localPath = path.join(RAW_DIR, path.basename(String(video.rawFileUrl || '')))
  if (video.rawFileUrl && fs.existsSync(localPath)) {
    return { path: localPath, isTemp: false }
  }

  if (video.rawFileUrl && isS3Configured()) {
    const tmpPath = path.join(RAW_DIR, `composite-download-${Date.now()}-${path.basename(String(video.rawFileUrl))}`)
    await fs.promises.mkdir(RAW_DIR, { recursive: true })
    await downloadFileFromStorage(video.rawFileUrl, tmpPath)
    return { path: tmpPath, isTemp: true }
  }

  return null
}

/**
 * Regenerates the composite for one portrait video and persists
 * thumbnailUrl / thumbnailKind / compositeConfig.
 *
 * @param {string} id - video id
 * @param {{ left, center, right }} compositePayload - validated config
 * @returns {Promise<Object|null>} updated video or null when not found
 * @throws {Error} with statusCode for expected failure modes
 */
export const regenerateVideoComposite = async (id, compositePayload) => {
  const video = await getVideoById(id)
  if (!video) {
    throw Object.assign(new Error('Video not found'), { statusCode: 404 })
  }

  if (video.orientation !== 'portrait') {
    throw Object.assign(new Error('Composite thumbnails are only available for portrait/narrow videos'), { statusCode: 400 })
  }

  const source = await resolveRawSource(video)
  if (!source) {
    throw Object.assign(
      new Error('Original video file is not available locally or in durable storage â€” composite cannot be regenerated'),
      { statusCode: 409 }
    )
  }

  const postersDir = path.join(POSTERS_ROOT_DIR, String(video._id))
  const videoId = String(video._id)
  let newCloudKey = null
  try {
    const { compositeConfig } = await generatePortraitComposite(
      String(video._id),
      source.path,
      postersDir,
      {
        duration: Number(video.duration || 0),
        sourceHeight: Number(video.mediaHeight || 0) || undefined,
        compositeConfig: compositePayload,
        meta: { videoId: String(video._id) },
      }
    )

    const oldCloudKey = getOwnedPosterKey(video.thumbnailUrl, videoId)
    let thumbnailUrl
    if (isS3Configured() && CDN_BASE_URL) {
      newCloudKey = `videos/${videoId}/posters/composite-${Date.now()}-${randomUUID()}.jpg`
      await uploadFile(path.join(postersDir, PORTRAIT_COMPOSITE_FILENAME), newCloudKey)
      thumbnailUrl = `${CDN_BASE_URL.replace(/\/$/, '')}/${newCloudKey}`
    } else {
      const localPath = `/uploads/posters/${videoId}/${PORTRAIT_COMPOSITE_FILENAME}?v=${Date.now()}`
      thumbnailUrl = BETTER_AUTH_URL
        ? `${BETTER_AUTH_URL.replace(/\/$/, '')}${localPath}`
        : localPath
    }

    let updated
    try {
      updated = await updateVideoFields(id, { thumbnailUrl, thumbnailKind: 'composite', compositeConfig })
      if (!updated) throw Object.assign(new Error('Video not found'), { statusCode: 404 })
    } catch (error) {
      if (newCloudKey) await deleteStorageObjects([newCloudKey]).catch(() => {})
      throw error
    }

    let oldThumbnailDeleteFailed = false
    if (oldCloudKey && oldCloudKey !== newCloudKey) {
      try {
        const deletion = await deleteStorageObjects([oldCloudKey])
        oldThumbnailDeleteFailed = deletion.failed.length > 0
        if (oldThumbnailDeleteFailed) {
          console.error(`[Composite] new thumbnail saved but old object deletion failed key=${oldCloudKey} code=${deletion.failed[0].code}`)
        }
      } catch (error) {
        oldThumbnailDeleteFailed = true
        console.error(`[Composite] new thumbnail saved but old object deletion failed key=${oldCloudKey}:`, error)
      }
    }

    return {
      thumbnailUrl: updated.thumbnailUrl,
      thumbnailKind: updated.thumbnailKind,
      compositeConfig: updated.compositeConfig,
      oldThumbnailDeleteFailed,
      video: updated,
    }
  } finally {
    if (source.isTemp) {
      fs.unlink(source.path, () => {})
    }
  }
}

export default { validateCompositePayload, regenerateVideoComposite }

