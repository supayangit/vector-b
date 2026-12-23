import { listAdminTags as listPgTags, getTagById, createTag, updateTag, deleteTag } from '../../repositories/tagRepository.js'
import { getPaginationMetadata } from '../../utils/pagination.js'

const slugify = (value) => String(value || '')
	.trim()
	.toLowerCase()
	.replace(/[^a-z0-9]+/g, '-')
	.replace(/^-+|-+$/g, '')

const normalizeTagPayload = (payload = {}) => {
	const name = String(payload.name || '').trim()
	if (!name) throw new Error('Tag name is required')

	return {
		name,
		slug: slugify(payload.slug || name),
		categoryIds: Array.isArray(payload.categoryIds) ? payload.categoryIds : [],
		usageCount: typeof payload.usageCount === 'number' ? payload.usageCount : 0,
		isActive: payload.isActive !== false,
	}
}

const toAdminTag = (tag) => ({
	id: String(tag._id || tag.id),
	name: tag.name,
	slug: tag.slug,
	categoryIds: Array.isArray(tag.categoryIds) ? tag.categoryIds.map((category) => String(category?._id || category)) : [],
	usageCount: tag.usageCount ?? 0,
	postCount: tag.postCount ?? 0,
	isActive: tag.isActive !== false,
	createdAt: tag.createdAt,
	updatedAt: tag.updatedAt,
})

export const listAdminTags = async ({ page = 1, limit = 15, search = '', status = '', sort = '' } = {}) => {
	const safePage = Math.max(1, Number(page) || 1)
	const safeLimit = Math.min(100, Math.max(1, Number(limit) || 15))
	const normalizedSearch = String(search).trim()
	const normalizedStatus = String(status).trim().toLowerCase()
	const result = await listPgTags({ page: safePage, limit: safeLimit, search: normalizedSearch, status: normalizedStatus, sort })

	return {
		tags: result.tags.map(toAdminTag),
		pagination: getPaginationMetadata(safePage, safeLimit, result.total),
	}
}

export const getAdminTagById = async (id) => {
	const tag = await getTagById(id)
	return tag ? toAdminTag(tag) : null
}

/** Thrown when a tag slug is already taken — carries the conflicting slugs so
 * the admin UI can mark the offending tokens in red. */
export class TagSlugExistsError extends Error {
	constructor(existingSlugs) {
		super(existingSlugs.length === 1 ? `Tag slug already exists: ${existingSlugs[0]}` : 'One or more tag slugs already exist.')
		this.name = 'TagSlugExistsError'
		this.statusCode = 409
		this.existingSlugs = existingSlugs
	}
}

export const createAdminTag = async (payload = {}) => {
	const payloadData = normalizeTagPayload(payload)

	// Fail FAST with the conflicting slug (structured error → 409 + existingSlugs)
	// instead of a raw unique-constraint error the UI cannot interpret.
	const existing = await (await import('../../repositories/tagRepository.js')).getTagBySlug(payloadData.slug)
	if (existing) {
		throw new TagSlugExistsError([payloadData.slug])
	}

	const newTag = await createTag(payloadData)
	return toAdminTag(newTag)
}

export const insertAdminTags = async (tagData) => {
	if (Array.isArray(tagData)) {
		const normalizedTags = tagData.map(normalizeTagPayload)
		const results = await Promise.allSettled(normalizedTags.map((tag) => createTag(tag)))
		const created = results.filter((result) => result.status === 'fulfilled').map((result) => result.value)
		const failures = results.filter((result) => result.status === 'rejected')
		if (failures.length) {
			const existingSlugs = normalizedTags.filter((tag, index) => results[index].status === 'rejected').map((tag) => tag.slug)
			throw new TagSlugExistsError(existingSlugs)
		}
		return created.map(toAdminTag)
	}

	return await createAdminTag(tagData)
}

export const updateAdminTag = async (id, changes = {}) => {
	if (changes.name !== undefined) {
		const name = String(changes.name).trim()
		if (!name) throw new Error('Tag name is required')
		changes.name = name
	}

	if (changes.slug !== undefined || changes.name !== undefined) {
		changes.slug = slugify(changes.slug || changes.name)
	}

	if (changes.categoryIds !== undefined) {
		changes.categoryIds = Array.isArray(changes.categoryIds) ? changes.categoryIds : []
	}

	if (changes.isActive !== undefined) changes.isActive = Boolean(changes.isActive)

	const tag = await updateTag(id, changes)

	return tag ? toAdminTag(tag) : null
}

export const deleteAdminTag = async (id) => {
	const tag = await deleteTag(id)
	if (!tag) return null

	return toAdminTag(tag)
}
