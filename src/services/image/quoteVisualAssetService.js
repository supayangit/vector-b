import { createHash, randomUUID } from 'node:crypto'
import { CDN_BASE_URL } from '../../config/env.js'
import { enqueueImageAsset, getImageQueue } from '../../queues/imageProcessingQueue.js'
import {
  claimVisualAsset, deleteVisualAssetRecord, detachUnreferencedImage, getVisualSource, listVisualAssets, markVisualAsset,
  persistVisualAsset, setPrimaryVisualAsset, setVisualQueueJob, upsertVisualAsset,
} from '../../repositories/quoteVisualAssetRepository.js'
import { renderFeedThumbnail, renderSocialCard, SOCIAL_TEMPLATES } from './quoteVisualRenderer.js'
import { FEED_THUMBNAIL_TEMPLATE_VERSION, SOCIAL_TEMPLATE_VERSION } from './visualAssetVersions.js'
import { deleteStorageObject, getStorageObjectBuffer, uploadStorageBuffer } from '../video/storageService.js'

export const fingerprintVisualSource = (source, version, templateId, generationId = null) => createHash('sha256').update(JSON.stringify(
  templateId === 'feed-thumbnail'
    ? ['feed-thumbnail', source.quote, source.speakerId, source.speakerName, source.role, source.contextImageId,
      source.speakerPhotoId, source.saidAt, source.saidWhere, source.verification, source.status === 'retracted', version, generationId]
    : [templateId, source.quote, source.speakerId, source.speakerName, source.role, source.contextImageId, source.speakerPhotoId,
      source.saidAt, source.saidWhere, source.verification, source.status === 'retracted', version, generationId],
)).digest('hex')
const imageUrl = (key) => key && CDN_BASE_URL ? `${CDN_BASE_URL.replace(/\/+$/, '')}/${key}` : null
export const makeVisualAssetKey = (asset) => `news/generated/${asset.quoteId}/${asset.templateId}-v${asset.version}-${asset.id}-${asset.sourceFingerprint}.webp`

const enqueueIfMissing = async (asset) => {
  if (asset.queueJobId) {
    const existing = await getImageQueue().getJob(asset.queueJobId).catch(() => null)
    if (existing) {
      const state = await existing.getState().catch(() => '')
      if (['waiting', 'active', 'delayed', 'paused', 'waiting-children', 'prioritized'].includes(state)) return existing
    }
  }
  const jobId = `quote-visual-${asset.id}-${randomUUID()}`
  await setVisualQueueJob(asset.id, jobId)
  const job = await enqueueImageAsset(asset.id, jobId)
  return job
}

export const listPostVisualAssets = async (quoteId) => {
  const source = await getVisualSource(quoteId)
  if (!source) return null
  const assets = await listVisualAssets(quoteId)
  return assets.map(({ key, ...asset }) => ({ ...asset, url: imageUrl(key) }))
}

const schedule = async (quoteId, templateId, { force = false } = {}) => {
  const source = await getVisualSource(quoteId)
  if (!source) { const error = new Error('Post not found'); error.statusCode = 404; throw error }
  if (templateId === 'feed-thumbnail' && !source.contextImageId) {
    const error = new Error('Upload a context photo before generating the feed thumbnail'); error.statusCode = 400; throw error
  }
  if (templateId !== 'feed-thumbnail' && !String(source.quote || '').trim()) {
    const error = new Error('Save the original quotation before generating social cards'); error.statusCode = 400; throw error
  }
  const version = templateId === 'feed-thumbnail' ? FEED_THUMBNAIL_TEMPLATE_VERSION : SOCIAL_TEMPLATE_VERSION
  const generationId = force ? randomUUID() : null
  const asset = await upsertVisualAsset({ id: randomUUID(), quoteId, templateId, templateVersion: version,
    sourceFingerprint: fingerprintVisualSource(source, version, templateId, generationId), source })
  if (asset.status === 'ready' && asset.version === version) return asset
  try {
    await enqueueIfMissing(asset)
  } catch (error) {
    await markVisualAsset(asset.id, 'failed', error.message)
    throw error
  }
  return { ...asset, status: 'queued' }
}

export const requestSocialCardGeneration = async (quoteId, templateId = 'all', options = {}) => {
  const templates = templateId === 'all' ? SOCIAL_TEMPLATES : [templateId]
  if (templates.some((item) => !SOCIAL_TEMPLATES.includes(item))) {
    const error = new Error('Unknown social-card template'); error.statusCode = 400; throw error
  }
  return Promise.all(templates.map((item) => schedule(quoteId, item, options)))
}

export const requestFeedThumbnailGeneration = async (quoteId, options = {}) => schedule(quoteId, 'feed-thumbnail', options)

export const selectPrimarySocialCard = (quoteId, assetId) => setPrimaryVisualAsset(quoteId, assetId)

export const retryPostVisualAsset = async (quoteId, assetId) => {
  const assets = await listPostVisualAssets(quoteId)
  if (!assets) return null
  const asset = assets.find((item) => item.id === assetId)
  if (!asset) return null
  if (!['failed', 'stale'].includes(asset.status)) {
    const error = new Error('Only failed or stale visual assets can be regenerated')
    error.statusCode = 409
    throw error
  }
  if (asset.templateId === 'feed-thumbnail') return requestFeedThumbnailGeneration(quoteId)
  return requestSocialCardGeneration(quoteId, asset.templateId)
}

export const deletePostVisualAsset = async (quoteId, assetId) => {
  const asset = await deleteVisualAssetRecord(quoteId, assetId)
  if (!asset) return null
  if (asset.key) {
    try {
      await deleteStorageObject(asset.key)
    } catch (error) {
      console.error('[quoteVisualAssets] storage cleanup failed after DB detach:', error?.message || error)
    }
  }
  return { id: assetId, deleted: true }
}

const setProgress = (assetId, value) => markVisualAsset(assetId, 'processing', null, value)

export const processVisualAssetJob = async (job) => {
  const asset = await claimVisualAsset(job.data.assetId, job.id)
  if (!asset) return { skipped: true }
  let uploadedKey = null
  try {
    const source = await getVisualSource(asset.quoteId)
    if (!source) throw new Error('Post no longer exists')
    if (fingerprintVisualSource(source, asset.version, asset.templateId) !== asset.sourceFingerprint) {
      await markVisualAsset(asset.id, 'stale', null, 0)
      return { stale: true }
    }
    await setProgress(asset.id, 10)
    let contextBuffer = null
    let speakerBuffer = null
    if (source.contextKey) contextBuffer = await getStorageObjectBuffer(source.contextKey)
    await job.updateProgress({ stage: 'source_loaded', percent: 35 })
    await setProgress(asset.id, 35)
    if (source.speakerKey) speakerBuffer = await getStorageObjectBuffer(source.speakerKey)
    const result = asset.templateId === 'feed-thumbnail'
      ? await renderFeedThumbnail(contextBuffer, speakerBuffer)
      : await renderSocialCard({ templateId: asset.templateId, contextBuffer, speakerBuffer,
        quote: source.quote, speakerName: source.speakerName, role: source.role,
        verification: source.verification, status: source.status, saidAt: source.saidAt, saidWhere: source.saidWhere })
    await job.updateProgress({ stage: 'rendered', percent: 75 })
    await setProgress(asset.id, 75)
    const key = makeVisualAssetKey(asset)
    uploadedKey = key
    await uploadStorageBuffer(key, result.data, result.mimeType)
    await job.updateProgress({ stage: 'uploaded', percent: 92 })
    const stored = await persistVisualAsset({
      assetId: asset.id, image: result, key,
      alt: source.headline || (asset.templateId === 'feed-thumbnail' ? 'Context photograph' : `${source.speakerName || 'Speaker'} quote card`),
      credit: source.contextCredit || source.speakerCredit || '', license: source.contextLicense || source.speakerLicense || null,
    })
    if (stored.stale) {
      await deleteStorageObject(key).catch(() => {})
      return { stale: true }
    }
    uploadedKey = null
    if (stored.oldImageId) {
      const oldKey = await detachUnreferencedImage(stored.oldImageId)
      if (oldKey) {
        await deleteStorageObject(oldKey).catch((error) => {
          console.error('[quoteVisualAssets] old derivative cleanup failed:', error?.message || error)
        })
      }
    }
    await job.updateProgress({ stage: 'ready', percent: 100 })
    return { assetId: asset.id, imageId: stored.imageId, width: result.width, height: result.height }
  } catch (error) {
    if (uploadedKey) {
      await deleteStorageObject(uploadedKey).catch(() => {})
    }
    const attempts = job.opts?.attempts || 1
    if ((job.attemptsMade || 0) + 1 >= attempts) await markVisualAsset(asset.id, 'failed', String(error?.message || 'Image processing failed').slice(0, 1000))
    throw error
  }
}

export const recoverQueuedVisualAssets = async () => {
  const { query } = await import('../../config/pg.js')
  await query(`UPDATE quote_social_cards SET status='queued',progress=0,updated_at=now()
    WHERE status='processing' AND updated_at < now() - interval '10 minutes'`)
  const { rows } = await query('SELECT id,queue_job_id AS "queueJobId" FROM quote_social_cards WHERE status=\'queued\' ORDER BY created_at LIMIT 500')
  for (const row of rows) await enqueueIfMissing(row).catch((error) => console.error('[imageWorker] recovery enqueue failed:', error.message))
}
