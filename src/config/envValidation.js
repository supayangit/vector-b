// Worker startup environment validation — fail fast with actionable errors
// instead of discovering misconfiguration mid-pipeline (or worse, silently).
import {
  DATABASE_URL,
  REDIS_URL,
  IS_PRODUCTION,
  S3_ENDPOINT,
  S3_BUCKET_NAME,
  AWS_ACCESS_KEY_ID,
  AWS_SECRET_ACCESS_KEY,
  CDN_BASE_URL,
} from './env.js'

// Cloud sync is all-or-nothing: the pipeline needs endpoint + credentials +
// bucket + CDN base. A partial set would make every video transcode locally
// and then either permanently fail to sync or silently serve off ephemeral
// local disk.
const CLOUD_SYNC_VARS = {
  S3_ENDPOINT,
  S3_BUCKET_NAME,
  AWS_ACCESS_KEY_ID,
  AWS_SECRET_ACCESS_KEY,
  CDN_BASE_URL,
}

export const assertPostgresEnv = () => {
  if (!DATABASE_URL) {
    throw new Error('[postgres] DATABASE_URL is required')
  }

  let parsed
  try {
    parsed = new URL(DATABASE_URL)
  } catch {
    throw new Error('[postgres] DATABASE_URL must be a valid PostgreSQL URL')
  }

  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error('[postgres] DATABASE_URL must use postgres:// or postgresql://')
  }
}

export const assertWorkerEnv = () => {
  const missing = []
  if (IS_PRODUCTION && !REDIS_URL) missing.push('REDIS_URL (required in production)')
  if (missing.length) {
    throw new Error(
      `[worker] Missing required environment variables: ${missing.join(', ')}. ` +
        'The transcode worker cannot start without them.'
    )
  }

  const provided = Object.entries(CLOUD_SYNC_VARS)
    .filter(([, value]) => Boolean(value))
    .map(([name]) => name)
  const required = Object.keys(CLOUD_SYNC_VARS)

  if (provided.length > 0 && provided.length < required.length) {
    const missingCloud = required.filter((name) => !provided.includes(name))
    throw new Error(
      `[worker] Cloud sync is PARTIALLY configured — set ALL of: ${required.join(', ')} ` +
        `(missing: ${missingCloud.join(', ')}), or remove them all to disable cloud sync. ` +
        'A partial config would leave videos failing to sync or serving from ephemeral local disk.'
    )
  }

  if (IS_PRODUCTION && provided.length === 0) {
    console.warn(
      '[worker] WARNING: cloud sync is disabled (no S3_*/CDN_BASE_URL configured). ' +
        'Processed videos will be served from the local /uploads directory, which is EPHEMERAL ' +
        'on most hosting platforms and is wiped on every deploy/restart.'
    )
  }

  return {
    cloudSyncEnabled: required.length > 0 && provided.length === required.length,
  }
}

export default assertWorkerEnv
