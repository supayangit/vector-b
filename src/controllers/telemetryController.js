import { resolveGeoFromRequest } from '../utils/telemetryGeo.js'
import { upsertTelemetryHeartbeat, TELEMETRY_RESOLUTION_LADDER as RESOLUTION_LADDER, TELEMETRY_MAX_HEARTBEAT_ELAPSED_SECONDS as MAX_HEARTBEAT_ELAPSED_SECONDS } from '../repositories/telemetryRepository.js'
import { isValidId } from '../utils/id.js'

const DEVICE_TYPES = new Set(['desktop', 'mobile', 'tablet'])
const RESOLUTION_SET = new Set(RESOLUTION_LADDER)
const MAX_SESSION_TOKEN_LENGTH = 128

export const sanitizeTelemetryErrorMessage = (message) => String(message || 'unknown error')
  .replace(/postgres(?:ql)?:\/\/[^\s'"`]+/gi, '[redacted-database-url]')
  .replace(/\b[a-z0-9-]+\.(?:pooler\.)?[^\s'"`]*neon\.tech\b/gi, '[redacted-host]')
  .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
  .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi, '[redacted-host]')
  .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[redacted-ip]')
  .replace(/\b[0-9a-f]{24}\b/gi, '[redacted-id]')
  .replace(/\b(?:sk|pk|cus|sub|evt)_(?:test_)?[A-Za-z0-9_-]+\b/g, '[redacted-provider-id]')
  .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted-token]')

export const logHeartbeatWriteFailure = (error, videoId, logger = console.error) => {
  const code = /^[A-Z0-9_]+$/.test(String(error?.code || '')) ? error.code : 'unknown'
  const safeVideoId = /^[0-9a-f]{24}$/i.test(String(videoId || '')) ? '[redacted-id]' : 'unknown'
  logger(`[TELEMETRY] heartbeat write failed code=${code} message=${sanitizeTelemetryErrorMessage(error?.message)} video=${safeVideoId}`)
}

export const dispatchHeartbeatWrite = (write, videoId, logger = console.error) =>
  Promise.resolve(write).catch((error) => logHeartbeatWriteFailure(error, videoId, logger))

const resolveUserId = (req) => {
  const value = req.user?.id ?? req.user?._id ?? null
  if (value == null || value === '') return null
  const id = String(value)
  return isValidId(id) ? id : null
}

const parseHeartbeat = (body = {}) => {
  const videoId = typeof body.videoId === 'string' ? body.videoId.trim() : ''
  if (!videoId) return { error: 'videoId is required' }
  if (!isValidId(videoId)) return { error: 'videoId must be a valid video id' }
  const sessionToken = typeof body.sessionToken === 'string' ? body.sessionToken.trim() : ''
  if (!sessionToken) return { error: 'sessionToken is required' }
  if (sessionToken.length > MAX_SESSION_TOKEN_LENGTH) return { error: `sessionToken must be at most ${MAX_SESSION_TOKEN_LENGTH} characters` }
  const currentTime = Number(body.currentTime)
  if (!Number.isFinite(currentTime) || currentTime < 0) return { error: 'currentTime must be a non-negative number of seconds' }
  let elapsed = Number(body.elapsed ?? 0)
  if (!Number.isFinite(elapsed) || elapsed < 0) return { error: 'elapsed must be a non-negative number of seconds' }
  elapsed = Math.min(elapsed, MAX_HEARTBEAT_ELAPSED_SECONDS)
  let bufferingEvents = Number(body.bufferingEvents ?? 0)
  if (!Number.isFinite(bufferingEvents) || bufferingEvents < 0) return { error: 'bufferingEvents must be a non-negative number' }
  bufferingEvents = Math.floor(bufferingEvents)
  const deviceType = body.deviceType ?? 'desktop'
  if (!DEVICE_TYPES.has(deviceType)) return { error: 'deviceType must be one of: desktop, mobile, tablet' }
  let resolution = typeof body.resolution === 'string' ? body.resolution.trim() : null
  if (!resolution || !RESOLUTION_SET.has(resolution)) resolution = null
  return { value: { videoId, sessionToken, currentTime, elapsed, bufferingEvents, deviceType, resolution } }
}

export const recordHeartbeat = async (req, res) => {
  const { error, value } = parseHeartbeat(req.body)
  if (error) return res.status(400).json({ success: false, message: error })
  const { videoId, sessionToken, currentTime, elapsed, bufferingEvents, deviceType, resolution } = value
  // The repository derives the same bucket from currentTime and performs one
  // atomic JSONB upsert. Dispatch without waiting to preserve the 204 contract.
  const write = upsertTelemetryHeartbeat({ videoId, userId: resolveUserId(req), sessionToken, currentTime, elapsed, bufferingEvents, deviceType, geo: resolveGeoFromRequest(req), resolution })
  dispatchHeartbeatWrite(write, videoId)
  return res.status(204).send()
}

export default { recordHeartbeat }
