import { GetObjectCommand } from '@aws-sdk/client-s3'
import { pipeline } from 'node:stream/promises'
import { S3_BUCKET_NAME } from '../config/env.js'
import { getS3Client } from '../config/s3Client.js'
import { getSocialCardDownload } from '../services/quoteSocialCardDownloadService.js'

const sendError = (res, statusCode, message) => res.status(statusCode).json({ success: false, message })
const isMissingObject = (error) => error?.name === 'NoSuchKey' || error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404

export const createSocialCardDownloadController = ({ getAsset, getObject }) => async (req, res) => {
  let asset
  try {
    asset = await getAsset({ quoteId: req.params.id, assetId: req.params.assetId })
  } catch (error) {
    return sendError(res, error?.statusCode || 500, error?.statusCode ? error.message : 'Could not prepare social-card download')
  }

  let object
  try {
    object = await getObject(asset.key)
  } catch (error) {
    if (isMissingObject(error)) return sendError(res, 404, 'Social card file is unavailable')
    if (error?.statusCode === 503) return sendError(res, 503, 'Social-card downloads are temporarily unavailable')
    return sendError(res, 502, 'Social-card storage is temporarily unavailable')
  }
  if (!object?.Body) return sendError(res, 404, 'Social card file is unavailable')

  res.status(200).set({
    'Content-Type': asset.mimeType,
    'Content-Disposition': `attachment; filename="${asset.filename}"`,
    'Cache-Control': 'private, no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
  })
  if (Number.isFinite(Number(object.ContentLength)) && object.ContentLength != null) {
    res.set('Content-Length', String(object.ContentLength))
  }

  try {
    await pipeline(object.Body, res)
  } catch {
    if (!res.headersSent) return sendError(res, 502, 'Social-card download was interrupted')
    res.destroy()
  }
}

export const downloadSocialCard = createSocialCardDownloadController({
  getAsset: getSocialCardDownload,
  getObject: async (key) => {
    const s3 = getS3Client()
    if (!s3 || !S3_BUCKET_NAME) throw Object.assign(new Error('Storage is not configured'), { statusCode: 503 })
    return s3.send(new GetObjectCommand({ Bucket: S3_BUCKET_NAME, Key: key }))
  },
})
