// Cloud object storage client (Cloudflare R2 / AWS S3) — Milestone 3
//
// Lazily constructed so importing this module never throws just because
// the S3_* env vars haven't been filled in yet (e.g. in local dev before
// cloud sync is configured). Callers should check isS3Configured() before
// relying on getS3Client().

import { S3Client } from '@aws-sdk/client-s3'
import {
	AWS_REGION,
	S3_ENDPOINT,
	AWS_ACCESS_KEY_ID,
	AWS_SECRET_ACCESS_KEY,
} from './env.js'

let cachedClient = null

export const isS3Configured = () =>
	Boolean(S3_ENDPOINT && AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY)

export const getS3Client = () => {
	if (!isS3Configured()) return null

	if (!cachedClient) {
		cachedClient = new S3Client({
			region: AWS_REGION || 'auto',
			endpoint: S3_ENDPOINT,
			credentials: {
				accessKeyId: AWS_ACCESS_KEY_ID,
				secretAccessKey: AWS_SECRET_ACCESS_KEY,
			},
		})
	}

	return cachedClient
}

export default getS3Client