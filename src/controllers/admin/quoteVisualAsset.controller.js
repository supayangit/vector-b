import {
  deletePostVisualAsset, listPostVisualAssets, requestFeedThumbnailGeneration,
  requestSocialCardGeneration, retryPostVisualAsset, selectPrimarySocialCard,
} from '../../services/image/quoteVisualAssetService.js'

const fail = (res, error) => res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Visual asset request failed' })
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export const validateVisualAssetParams = (req, res, needsAsset = false) => {
  const values = [['id', req.params?.id], ...(needsAsset ? [['assetId', req.params?.assetId]] : [])]
  for (const [field, value] of values) {
    if (!UUID_PATTERN.test(String(value || ''))) {
      res.status(400).json({ success: false, message: `${field} must be a valid UUID` })
      return false
    }
  }
  return true
}

export const getVisualAssets = async (req, res) => {
  if (!validateVisualAssetParams(req, res)) return
  try {
    const data = await listPostVisualAssets(req.params.id)
    return data ? res.json({ success: true, data }) : res.status(404).json({ success: false, message: 'Post not found' })
  } catch (error) { return fail(res, error) }
}

export const generateSocialCards = async (req, res) => {
  if (!validateVisualAssetParams(req, res)) return
  try {
    const data = await requestSocialCardGeneration(req.params.id, req.body?.templateId || 'all', { force: req.body?.force === true })
    return res.status(202).json({ success: true, data })
  } catch (error) { return fail(res, error) }
}

export const generateFeedThumbnail = async (req, res) => {
  if (!validateVisualAssetParams(req, res)) return
  try { return res.status(202).json({ success: true, data: await requestFeedThumbnailGeneration(req.params.id, { force: req.body?.force === true }) }) }
  catch (error) { return fail(res, error) }
}

export const selectPrimaryCard = async (req, res) => {
  if (!validateVisualAssetParams(req, res, true)) return
  try {
    const data = await selectPrimarySocialCard(req.params.id, req.params.assetId)
    return data ? res.json({ success: true, data }) : res.status(404).json({ success: false, message: 'Ready social card not found' })
  } catch (error) { return fail(res, error) }
}

export const retryVisualAsset = async (req, res) => {
  if (!validateVisualAssetParams(req, res, true)) return
  try {
    const data = await retryPostVisualAsset(req.params.id, req.params.assetId)
    return data ? res.status(202).json({ success: true, data }) : res.status(404).json({ success: false, message: 'Visual asset not found' })
  } catch (error) { return fail(res, error) }
}

export const deleteVisualAsset = async (req, res) => {
  if (!validateVisualAssetParams(req, res, true)) return
  try {
    const data = await deletePostVisualAsset(req.params.id, req.params.assetId)
    return data ? res.json({ success: true, data }) : res.status(404).json({ success: false, message: 'Visual asset not found' })
  } catch (error) { return fail(res, error) }
}

export const visualAssetEvents = async (req, res) => {
  if (!validateVisualAssetParams(req, res)) return
  const initial = await listPostVisualAssets(req.params.id).catch(() => null)
  if (!initial) return res.status(404).json({ success: false, message: 'Post not found' })
  res.status(200)
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
  res.flushHeaders?.()
  let closed = false
  let last = ''
  const started = Date.now()
  const send = async () => {
    if (closed) return
    const data = await listPostVisualAssets(req.params.id).catch(() => null)
    if (!data) { res.write('event: error\ndata: {"message":"Post not found"}\n\n'); return finish() }
    const serialized = JSON.stringify(data)
    if (serialized !== last) { res.write(`event: status\ndata: ${serialized}\n\n`); last = serialized }
    if (!data.some((asset) => ['queued', 'processing'].includes(asset.status)) || Date.now() - started > 120000) finish()
  }
  const timer = setInterval(() => { void send() }, 1200)
  const heartbeat = setInterval(() => { if (!closed) res.write(': keep-alive\n\n') }, 15000)
  const finish = () => { if (closed) return; closed = true; clearInterval(timer); clearInterval(heartbeat); res.end() }
  req.on('close', finish)
  await send()
}
