import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { CDN_BASE_URL, S3_BUCKET_NAME } from '../config/env.js'
import { getS3Client } from '../config/s3Client.js'

const avatarPrefix = 'avatars/'

export const uploadAvatarBuffer = async (buffer, key, contentType) => {
	const s3 = getS3Client()
	if (!s3 || !S3_BUCKET_NAME || !CDN_BASE_URL) throw new Error('Avatar cloud storage is not configured.')
	await s3.send(new PutObjectCommand({
		Bucket: S3_BUCKET_NAME,
		Key: key,
		Body: buffer,
		ContentType: contentType,
		CacheControl: 'public, max-age=31536000, immutable',
	}))
	return `${CDN_BASE_URL.replace(/\/+$/, '')}/${key}`
}

export const deleteAvatarByKey = async (key) => {
	if (typeof key !== 'string' || !key.startsWith(avatarPrefix) || key.includes('..')) return false
	const s3 = getS3Client()
	if (!s3 || !S3_BUCKET_NAME) return false
	await s3.send(new DeleteObjectCommand({ Bucket: S3_BUCKET_NAME, Key: key }))
	return true
}

export const deleteAvatarByUrl = async (url) => {
	if (!url || !CDN_BASE_URL) return false
	const base = `${CDN_BASE_URL.replace(/\/+$/, '')}/`
	if (typeof url !== 'string' || !url.startsWith(base)) return false
	const key = decodeURIComponent(url.slice(base.length))
	if (!/^avatars\/[0-9a-f-]+\.(jpg|png|webp)$/i.test(key)) return false
	return deleteAvatarByKey(key)
}
