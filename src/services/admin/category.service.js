import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { randomUUID } from 'node:crypto'
import { CDN_BASE_URL, S3_BUCKET_NAME } from '../../config/env.js'
import { getS3Client } from '../../config/s3Client.js'
import { listAdminCategories as listPgCategories, getCategoryById, createCategory, updateCategory, deleteCategory } from '../../repositories/categoryRepository.js'
import { listPublishedVideos, getVideoById } from '../../repositories/videoRepository.js'
import { withTransaction } from '../../config/pg.js'
import { isValidId } from '../../utils/id.js'
import { getPaginationMetadata } from '../../utils/pagination.js'
import { invalidateGuestCategoryRail } from '../recommendation/recommendationCache.js'

const slugify = (value) => String(value || '')
	.trim()
	.toLowerCase()
	.replace(/[^a-z0-9]+/g, '-')
	.replace(/^-+|-+$/g, '')

const normalizeCategoryPayload = (payload = {}) => {
	const name = String(payload.name || '').trim()
	if (!name) throw new Error('Category name is required')

	return {
		name,
		slug: slugify(payload.slug || name),
		thumbnailUrl: typeof payload.thumbnailUrl === 'string' ? payload.thumbnailUrl.trim() : '',
		thumbnailSource: ['', 'upload', 'video'].includes(payload.thumbnailSource) ? payload.thumbnailSource : '',
		thumbnailKey: typeof payload.thumbnailKey === 'string' ? payload.thumbnailKey.trim() : '',
		thumbnailVideoId: payload.thumbnailVideoId || null,
		tagIds: Array.isArray(payload.tagIds) ? payload.tagIds.map(String) : [],
		usageCount: typeof payload.usageCount === 'number' ? payload.usageCount : 0,
		isActive: payload.isActive !== false,
		// Hybrid Velocity rail pinning (admin-settable).
		priorityIndex: Number.isFinite(Number(payload.priorityIndex)) ? Number(payload.priorityIndex) : 0,
		isSticky: payload.isSticky === true,
	}
}

const toAdminCategory = (category, tags = []) => ({
	id: String(category._id || category.id),
	name: category.name,
	slug: category.slug,
	thumbnail: category.thumbnailUrl || '',
	thumbnailUrl: category.thumbnailUrl || '',
	thumbnailSource: category.thumbnailSource || '',
	thumbnailVideoId: category.thumbnailVideoId ? String(category.thumbnailVideoId) : null,
	tagIds: Array.isArray(category.tagIds) ? category.tagIds.map((tag) => String(tag?._id || tag)) : [],
	tags: Array.isArray(tags)
		? tags.map((tag) => ({ id: String(tag._id || tag.id), name: tag.name, slug: tag.slug }))
		: [],
	usageCount: category.usageCount ?? 0,
	postCount: category.postCount ?? 0,
	isActive: category.isActive !== false,
	// Hybrid Velocity rail pinning (echoed so toggle responses reflect the
	// persisted state).
	isSticky: category.isSticky === true,
	priorityIndex: category.priorityIndex ?? 0,
	createdAt: category.createdAt,
	updatedAt: category.updatedAt,
})

export const listAdminCategories = async ({ page = 1, limit = 15, search = '', status = '', sort = '' } = {}) => {
	const safePage = Math.max(1, Number(page) || 1)
	const safeLimit = Math.min(100, Math.max(1, Number(limit) || 15))
	const normalizedSearch = String(search).trim()
	const normalizedStatus = String(status).trim().toLowerCase()
	const result = await listPgCategories({ page: safePage, limit: safeLimit, search: normalizedSearch, status: normalizedStatus, sort })

	return {
		categories: result.categories.map((category) => toAdminCategory(category, category.tagIds)),
		pagination: getPaginationMetadata(safePage, safeLimit, result.total),
	}
}

export const getAdminCategoryById = async (id) => {
	const category = await getCategoryById(id)
	if (!category) return null
	return toAdminCategory(category, category.tagIds)
}

export const createAdminCategory = async (payload = {}) => {
	const payloadData = normalizeCategoryPayload(payload)
	const newCategory = await createCategory(payloadData)

	// The guest rail cache is now stale (a NEW potentially-sticky category
	// exists) — drop it so the next guest request serves fresh ordering.
	// Fail-open: the cache helper never throws.
	await invalidateGuestCategoryRail()

	return toAdminCategory(newCategory)
}

export const updateAdminCategory = async (id, changes = {}) => {
	if (changes.name !== undefined) {
		const name = String(changes.name).trim()
		if (!name) throw new Error('Category name is required')
		changes.name = name
	}

	if (changes.slug !== undefined || changes.name !== undefined) {
		changes.slug = slugify(changes.slug || changes.name)
	}

	if (changes.tagIds !== undefined) {
		changes.tagIds = Array.isArray(changes.tagIds) ? changes.tagIds.map(String) : []
	}

	if (changes.isActive !== undefined) changes.isActive = Boolean(changes.isActive)
	if (changes.thumbnailUrl !== undefined) changes.thumbnailUrl = String(changes.thumbnailUrl || '').trim()
	if (changes.thumbnailSource !== undefined && !['', 'upload', 'video'].includes(changes.thumbnailSource)) {
		throw new Error('Invalid category thumbnail source')
	}
	if (changes.thumbnailKey !== undefined) changes.thumbnailKey = String(changes.thumbnailKey || '').trim()
	if (changes.thumbnailVideoId !== undefined) {
		changes.thumbnailVideoId = changes.thumbnailVideoId || null
	}

	// Hybrid Velocity rail pinning (admin-settable).
	if (changes.priorityIndex !== undefined) changes.priorityIndex = Number(changes.priorityIndex) || 0
	if (changes.isSticky !== undefined) changes.isSticky = Boolean(changes.isSticky)

	const existingCategory = await getCategoryById(id)
	if (!existingCategory) return null
	const updatedCategory = await withTransaction((client) => updateCategory(id, changes, client))

	if (!updatedCategory) return null


	// Rail-pinning / rail-ordering fields may have changed (isSticky,
	// priorityIndex, name/slug/usageCount all feed the guest rail) — drop the
	// cached guest rail so the next guest request serves the fresh ordering.
	// Fail-open: the cache helper never throws.
	await invalidateGuestCategoryRail()

	return toAdminCategory(updatedCategory)
}

export const deleteAdminCategory = async (id) => {
	const deletedCategory = await withTransaction((client) => deleteCategory(id, client))
	if (!deletedCategory) return null
	if (deletedCategory.thumbnailSource === 'upload' && deletedCategory.thumbnailKey) {
		try {
			await deleteCategoryThumbnailObject(deletedCategory.thumbnailKey)
		} catch (error) {
			console.error('[categoryThumbnail] deleted category thumbnail cleanup failed:', error.message)
		}
	}


	// The deleted category may still sit in the cached guest rail — drop it.
	await invalidateGuestCategoryRail()

	return toAdminCategory(deletedCategory)
}

const CATEGORY_THUMB_PREFIX = 'category-thumbnails/'
const CATEGORY_THUMB_EXTENSIONS = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }

const deleteCategoryThumbnailObject = async (key) => {
	if (!key) return
	if (typeof key !== 'string' || !/^category-thumbnails\/[a-f\d]{24}\/[a-f\d-]+\.(jpg|png|webp)$/i.test(key)) {
		throw new Error('Invalid category thumbnail storage key')
	}
	const s3 = getS3Client()
	if (!s3 || !S3_BUCKET_NAME) throw new Error('Category thumbnail cloud storage is not configured')
	await s3.send(new DeleteObjectCommand({ Bucket: S3_BUCKET_NAME, Key: key }))
}

const replaceCategoryThumbnail = async (category, fields) => {
	const oldKey = category.thumbnailSource === 'upload' ? category.thumbnailKey : ''
	const updated = await withTransaction((client) => updateCategory(category._id, fields, client))
	if (!updated) throw new Error('Category not found')
	if (oldKey && oldKey !== fields.thumbnailKey) {
		try {
			await deleteCategoryThumbnailObject(oldKey)
		} catch (error) {
			console.error('[categoryThumbnail] old cloud thumbnail cleanup failed:', error.message)
			// Keep the database from pointing at the new thumbnail when the old
			// cloud object could not be removed. The upload caller will clean up
			// its newly uploaded object after this rollback.
			await withTransaction(async (client) => {
				const current = await getCategoryById(category._id, client)
				if (current?.thumbnailUrl === updated.thumbnailUrl && current?.thumbnailKey === updated.thumbnailKey) await updateCategory(category._id, {
					thumbnailUrl: category.thumbnailUrl || '',
					thumbnailSource: category.thumbnailSource || '',
					thumbnailKey: category.thumbnailKey || '',
					thumbnailVideoId: category.thumbnailVideoId || null,
				}, client)
			})
			throw new Error('Could not remove the previous category thumbnail from cloud storage')
		}
	}
	await invalidateGuestCategoryRail()
	return updated
}

export const uploadCategoryThumbnail = async (categoryId, file) => {
	if (!isValidId(categoryId)) throw new Error('Invalid category ID')
	if (!file?.buffer?.length) throw new Error('Thumbnail image is required')
	const extension = CATEGORY_THUMB_EXTENSIONS[file.mimetype]
	if (!extension) throw new Error('Thumbnail must be a JPG, PNG, or WebP image')
	const bytes = file.buffer
	const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
	const isPng = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
	const isWebp = bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
	if ((extension === 'jpg' && !isJpeg) || (extension === 'png' && !isPng) || (extension === 'webp' && !isWebp)) {
		throw new Error('Thumbnail file content does not match its image type')
	}
	const category = await getCategoryById(categoryId)
	if (!category) return null
	const s3 = getS3Client()
	if (!s3 || !S3_BUCKET_NAME || !CDN_BASE_URL) throw new Error('Category thumbnail cloud storage is not configured')

	const key = `${CATEGORY_THUMB_PREFIX}${categoryId}/${randomUUID()}.${extension}`
	await s3.send(new PutObjectCommand({
		Bucket: S3_BUCKET_NAME,
		Key: key,
		Body: file.buffer,
		ContentType: file.mimetype,
		CacheControl: 'public, max-age=31536000, immutable',
	}))
	try {
		return await replaceCategoryThumbnail(category, {
			thumbnailUrl: `${CDN_BASE_URL.replace(/\/+$/, '')}/${key}`,
			thumbnailSource: 'upload',
			thumbnailKey: key,
			thumbnailVideoId: null,
		})
	} catch (error) {
		await deleteCategoryThumbnailObject(key).catch((cleanupError) => {
			console.error('[categoryThumbnail] unreferenced upload cleanup failed:', cleanupError.message)
		})
		throw error
	}
}

const getVideoThumbnail = (video) => {
	if (typeof video.thumbnailUrl === 'string' && video.thumbnailUrl) return video.thumbnailUrl
	const first = Array.isArray(video.generatedThumbnails) ? video.generatedThumbnails[0] : null
	return typeof first === 'string' ? first : first?.url || first?.src || first?.thumbnailUrl || ''
}

export const listCategoryThumbnailCandidates = async (categoryId, { offset = 0, limit = 5 } = {}) => {
	if (!isValidId(categoryId)) throw new Error('Invalid category ID')
	if (!(await getCategoryById(categoryId))) return null
	const safeOffset = Math.max(0, Math.floor(Number(offset) || 0))
	const safeLimit = Math.min(5, Math.max(1, Math.floor(Number(limit) || 5)))
	const { videos, total } = await listPublishedVideos({ categoryId, offset: safeOffset, skip: safeOffset, page: 1, limit: safeLimit, order: 'popular', hasThumbnail: true })
	const candidates = videos.map((video) => ({
		videoId: String(video._id),
		title: video.title || 'Untitled video',
		thumbnailUrl: getVideoThumbnail(video),
		viewsCount: Number(video.stats?.viewsCount) || 0,
	})).filter((video) => video.thumbnailUrl)
	return { candidates, offset: safeOffset, limit: safeLimit, total, hasMore: safeOffset + safeLimit < total }
}

export const setCategoryVideoThumbnail = async (categoryId, videoId) => {
	if (!isValidId(categoryId) || !isValidId(videoId)) throw new Error('Invalid category or video ID')
	const category = await getCategoryById(categoryId)
	if (!category) return null
	const video = await getVideoById(videoId)
	if (!video || video.status !== 'published' || !video.categoryIds.some((item) => String(item._id || item) === String(categoryId))) throw new Error('Selected video is not available in this category')
	if (!video) throw new Error('Selected video is not available in this category')
	const thumbnailUrl = getVideoThumbnail(video)
	if (!thumbnailUrl) throw new Error('Selected video does not have a thumbnail')
	return replaceCategoryThumbnail(category, {
		thumbnailUrl,
		thumbnailSource: 'video',
		thumbnailKey: '',
		thumbnailVideoId: video._id,
	})
}
