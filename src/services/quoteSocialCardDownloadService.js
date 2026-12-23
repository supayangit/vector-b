import { getPublishedReadySocialCardDownload } from '../repositories/quoteSocialCardDownloadRepository.js'

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const mimeExtensions = new Map([
  ['image/webp', 'webp'],
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/avif', 'avif'],
])
const invalid = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode })

export const makeSocialCardDownloadMetadata = (asset) => {
  const extension = mimeExtensions.get(String(asset?.mimeType || '').toLowerCase())
  if (!extension) throw invalid('Social card image format is unavailable', 415)
  const safeSlug = String(asset.slug || 'news-post').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'news-post'
  const safeTemplate = ['editorial-photograph', 'signature-design', 'layered-portrait'].includes(asset.templateId)
    ? asset.templateId
    : 'social-card'
  return {
    mimeType: String(asset.mimeType).toLowerCase(),
    filename: `${safeSlug}-${safeTemplate}.${extension}`,
  }
}

export const getSocialCardDownload = async ({ quoteId, assetId }) => {
  if (typeof quoteId !== 'string' || !uuidPattern.test(quoteId)) throw invalid('Invalid quote ID')
  if (typeof assetId !== 'string' || !uuidPattern.test(assetId)) throw invalid('Invalid social-card asset ID')
  const asset = await getPublishedReadySocialCardDownload(quoteId, assetId)
  if (!asset?.key) throw invalid('Ready social card not found', 404)
  return { ...asset, ...makeSocialCardDownloadMetadata(asset) }
}
