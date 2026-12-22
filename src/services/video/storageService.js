// Recursive cloud upload service (Cloudflare R2 / AWS S3) — Milestone 3
//
// Walks a local directory tree and pushes every file it finds up to the
// bucket under a given cloud key prefix, preserving relative paths and
// setting a streaming-friendly Content-Type per extension.

import fs from 'fs'
import path from 'path'
import {
	PutObjectCommand,
	GetObjectCommand,
	ListObjectsV2Command,
	DeleteObjectsCommand,
	DeleteObjectCommand,
} from '@aws-sdk/client-s3'
import { getS3Client } from '../../config/s3Client.js'
import { S3_BUCKET_NAME } from '../../config/env.js'

const MIME_TYPES = {
	'.m3u8': 'application/x-mpegURL',
	'.ts': 'video/MP2T',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.vtt': 'text/vtt',
}

// How many files we'll have in flight to S3 at once. Kept modest - an HLS
// output dir can easily be 15-30 files (5 ladder rungs x playlist+segments)
// and we don't want to open that many sockets/file handles simultaneously.
const UPLOAD_CONCURRENCY = 6

const getMimeType = (filePath) =>
	MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream'

export const getStorageObjectBuffer = async (cloudKey) => {
	const s3 = getS3Client()
	if (!s3) throw new Error('S3 client is not configured (missing S3_* env vars)')
	const { Body } = await s3.send(new GetObjectCommand({ Bucket: S3_BUCKET_NAME, Key: cloudKey }))
	if (!Body) throw new Error('S3 GET returned no body')
	if (typeof Body.transformToByteArray === 'function') return Buffer.from(await Body.transformToByteArray())
	const chunks = []
	for await (const chunk of Body) chunks.push(Buffer.from(chunk))
	return Buffer.concat(chunks)
}

export const uploadStorageBuffer = async (cloudKey, buffer, contentType) => {
	const s3 = getS3Client()
	if (!s3) throw new Error('S3 client is not configured (missing S3_* env vars)')
	await s3.send(new PutObjectCommand({
		Bucket: S3_BUCKET_NAME, Key: cloudKey, Body: buffer, ContentType: contentType,
		CacheControl: 'public, max-age=31536000, immutable',
	}))
	return cloudKey
}

export const deleteStorageObject = async (cloudKey) => {
	const s3 = getS3Client()
	if (!s3 || !cloudKey) return false
	await s3.send(new DeleteObjectCommand({ Bucket: S3_BUCKET_NAME, Key: cloudKey }))
	return true
}

/**
 * Recursively collects every file under `rootDir`, returning both its
 * absolute path on disk and its path relative to `rootDir` (posix-style,
 * so it's safe to use directly as (part of) an S3 key on any OS).
 */
const collectFiles = (rootDir, currentDir = rootDir, collected = []) => {
	const entries = fs.readdirSync(currentDir, { withFileTypes: true })

	for (const entry of entries) {
		const absolutePath = path.join(currentDir, entry.name)

		if (entry.isDirectory()) {
			collectFiles(rootDir, absolutePath, collected)
		} else if (entry.isFile()) {
			const relativeKey = path.relative(rootDir, absolutePath).split(path.sep).join('/')
			collected.push({ absolutePath, relativeKey })
		}
	}

	return collected
}

/**
 * Uploads one file by streaming it from disk to the configured S3/R2 bucket.
 * This avoids buffering the entire raw video in memory.
 */
export const uploadFile = async (absolutePath, cloudKey) => {
	const s3 = getS3Client()
	if (!s3) throw new Error('S3 client is not configured (missing S3_* env vars)')

	const stream = fs.createReadStream(absolutePath)

	await s3.send(
		new PutObjectCommand({
			Bucket: S3_BUCKET_NAME,
			Key: cloudKey,
			Body: stream,
			ContentType: getMimeType(absolutePath),
		})
	)

	return cloudKey
}

/**
 * Downloads an object from the configured S3/R2 bucket into a local file.
 * Streams the download to disk to avoid buffering the entire object in memory.
 * Returns the destination path on success.
 */
export const downloadFileFromStorage = async (cloudKey, destinationPath) => {
	const s3 = getS3Client()
	if (!s3) throw new Error('S3 client is not configured (missing S3_* env vars)')

	const { Body } = await s3.send(new GetObjectCommand({ Bucket: S3_BUCKET_NAME, Key: cloudKey }))
	if (!Body) throw new Error('S3 GET returned no body')

	await fs.promises.mkdir(path.dirname(destinationPath), { recursive: true })

	// Body is a readable stream in Node.js SDK v3
	const writeStream = fs.createWriteStream(destinationPath)
	await new Promise((resolve, reject) => {
		Body.pipe(writeStream)
		Body.on('error', reject)
		writeStream.on('finish', resolve)
		writeStream.on('error', reject)
	})

	return destinationPath
}

const uploadInBatches = async (files, cloudPrefix) => {
	const uploadedKeys = []

	for (let i = 0; i < files.length; i += UPLOAD_CONCURRENCY) {
		const batch = files.slice(i, i + UPLOAD_CONCURRENCY)
		// eslint-disable-next-line no-await-in-loop
		const results = await Promise.all(
			batch.map(({ absolutePath, relativeKey }) =>
				uploadFile(absolutePath, `${cloudPrefix}/${relativeKey}`)
			)
		)
		uploadedKeys.push(...results)
	}

	return uploadedKeys
}

/**
 * Recursively uploads every file under `localDirPath` to the bucket under
 * `cloudPrefix` (e.g. "videos/[videoId]/hls"), preserving the directory's
 * relative structure. Returns the list of cloud keys that were written.
 *
 * @param {string} localDirPath
 * @param {string} cloudPrefix
 * @returns {Promise<string[]>}
 */
export const uploadDirectoryToStorage = async (localDirPath, cloudPrefix) => {
	if (!fs.existsSync(localDirPath)) {
		throw new Error(`Local directory does not exist: ${localDirPath}`)
	}

	const files = collectFiles(localDirPath)
	if (!files.length) return []

	return uploadInBatches(files, cloudPrefix)
}

// ---- Cloud deletion (admin storage cleanup) ---------------------------------

// Hard S3 protocol limit for a single DeleteObjects request.
const MAX_DELETE_BATCH = 1000
// A video cloud prefix can only ever be `videos/<24-hex-id>/` — this
// regex IS the "never delete arbitrary prefixes" guard (spec §9).
const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/

/** Builds the cloud key prefix that belongs to exactly one video. */
export const buildVideoCloudPrefix = (videoId) => {
	const id = String(videoId || '')
	if (!OBJECT_ID_RE.test(id)) {
		throw new Error('Invalid video id — refusing to build a deletion prefix')
	}
	return `videos/${id.toLowerCase()}`
}

/**
 * Lists every object key under `prefix`, handling ListObjectsV2 pagination
 * (1000 keys per page). Returns [] when the prefix doesn't exist.
 */
export const listStorageKeys = async (prefix) => {
	const s3 = getS3Client()
	if (!s3) throw new Error('S3 client is not configured (missing S3_* env vars)')

	const keys = []
	let continuationToken
	do {
		// eslint-disable-next-line no-await-in-loop
		const page = await s3.send(
			new ListObjectsV2Command({
				Bucket: S3_BUCKET_NAME,
				Prefix: prefix,
				MaxKeys: 1000,
				...(continuationToken ? { ContinuationToken: continuationToken } : {}),
			})
		)
		for (const entry of page.Contents || []) {
			if (entry.Key) keys.push(entry.Key)
		}
		continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined
	} while (continuationToken)

	return keys
}

/**
 * Deletes object keys in S3-protocol batches of up to 1000. Missing objects
 * are a per-protocol SUCCESS (S3/R2 treat unknown keys as deleted), so
 * already-missing objects never fail the cleanup. Returns a granular result
 * so partial failures stay visible.
 *
 * @param {string[]} keys
 * @param {{ onBatch?: (info: {current: number, total: number, batchDeleted: number}) => void }} [options]
 * @returns {Promise<{ requested: number, deleted: number, failed: Array<{key: string, code: string}> }>}
 */
export const deleteStorageObjects = async (keys, { onBatch } = {}) => {
	const s3 = getS3Client()
	if (!s3) throw new Error('S3 client is not configured (missing S3_* env vars)')

	const failed = []
	let deleted = 0

	for (let i = 0; i < keys.length; i += MAX_DELETE_BATCH) {
		const batch = keys.slice(i, i + MAX_DELETE_BATCH)
		// eslint-disable-next-line no-await-in-loop
		const response = await s3.send(
			new DeleteObjectsCommand({
				Bucket: S3_BUCKET_NAME,
				Delete: {
					Objects: batch.map((Key) => ({ Key })),
					Quiet: true,
				},
			})
		)
		deleted += batch.length
		for (const err of response.Errors || []) {
			failed.push({ key: err.Key, code: err.Code || 'Unknown' })
			deleted -= 1
		}
		onBatch?.({ current: Math.min(i + batch.length, keys.length), total: keys.length, batchDeleted: batch.length - (response.Errors || []).length })
	}

	return { requested: keys.length, deleted, failed }
}

/**
 * Lightweight existence check for a single object key using HeadObject.
 * Returns true when the object exists and is reachable, false otherwise.
 */
export const existsInStorage = async (cloudKey) => {
	const s3 = getS3Client()
	if (!s3) return false
	try {
		// Use HeadObjectCommand to check existence without downloading
		// the object's contents.
		const { HeadObjectCommand } = await import('@aws-sdk/client-s3')
		await s3.send(new HeadObjectCommand({ Bucket: S3_BUCKET_NAME, Key: cloudKey }))
		return true
	} catch (err) {
		// If not found or access denied, treat as missing. Do not throw.
		return false
	}
}

/**
 * Deletes every cloud object belonging to one video (`videos/<videoId>/…` —
 * HLS variants, master playlist, VTT, sprite, posters, thumbnails).
 * Progress is reported per batch so the UI reflects real deleted counts.
 *
 * @param {string} videoId
 * @param {{ onProgress?: (info: {stage: string, current: number, total: number, message: string}) => void }} [options]
 * @returns {Promise<{ status: 'deleted'|'nothing_to_delete'|'partial', found: number, deleted: number, failed: Array<{key: string, code: string}> }>}
 */
export const deleteVideoCloudStorage = async (videoId, { onProgress } = {}) => {
	// Keep the slash boundary so a purge can only match objects inside this
	// video's directory, never a similarly prefixed key beside it.
	const prefix = `${buildVideoCloudPrefix(videoId)}/`
	const keys = await listStorageKeys(prefix)

	if (!keys.length) {
		return { status: 'nothing_to_delete', found: 0, deleted: 0, failed: [] }
	}

	const result = await deleteStorageObjects(keys, {
		onBatch: ({ current, total }) =>
			onProgress?.({
				stage: 'cloud',
				current,
				total,
				message: `Deleted ${current} of ${total} cloud objects`,
			}),
	})

	return {
		status: result.failed.length ? 'partial' : 'deleted',
		found: keys.length,
		deleted: result.deleted,
		failed: result.failed,
	}
}

export default {
	uploadDirectoryToStorage,
	listStorageKeys,
	deleteStorageObjects,
	deleteVideoCloudStorage,
	buildVideoCloudPrefix,
	uploadFile,
	downloadFileFromStorage,
	existsInStorage,
}
