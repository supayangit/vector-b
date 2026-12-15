import {
	createAdminTag,
	deleteAdminTag,
	getAdminTagById,
	insertAdminTags,
	listAdminTags,
	updateAdminTag,
} from '../../services/admin/tag.service.js'
import { recordActivity } from '../../services/admin/activity.service.js'

const sendError = (res, error, message) => res.status(500).json({
	success: false,
	message: error.message || message,
})

export const getTags = async (req, res) => {
	try {
		const result = await listAdminTags(req.query)
		return res.status(200).json({ success: true, data: result.tags, pagination: result.pagination })
	} catch (error) {
		return sendError(res, error, 'Failed to fetch admin tags')
	}
}

export const getTag = async (req, res) => {
	try {
		const tag = await getAdminTagById(req.params.id)
		if (!tag) return res.status(404).json({ success: false, message: 'Tag not found' })
		return res.status(200).json({ success: true, data: tag })
	} catch (error) {
		return sendError(res, error, 'Failed to fetch admin tag')
	}
}

export const createTag = async (req, res) => {
	try {
		const payload = req.body

		if (!payload || (Array.isArray(payload) && payload.length === 0)) {
			return res.status(400).json({
				success: false,
				statusCode: 400,
				message: 'Tag data payload is required.',
			})
		}

		const result = await insertAdminTags(payload)

		// Record activity: admin created tag(s)
		try {
			const actorId = req.user?.id || req.session?.user?.id || null
			if (actorId) {
				if (Array.isArray(result)) {
					// Record activity for each tag created in bulk
					for (const tag of result) {
						await recordActivity({
							actorId,
							actorType: 'admin',
							action: 'tag_created',
							entityType: 'tag',
							entityId: tag.id || tag._id,
							metadata: { name: tag.name },
						})
					}
				} else {
					// Single tag
					await recordActivity({
						actorId,
						actorType: 'admin',
						action: 'tag_created',
						entityType: 'tag',
						entityId: result.id || result._id,
						metadata: { name: result.name },
					})
				}
			}
		} catch (err) {
			console.error('Failed to record activity for tag create', err)
		}

		return res.status(201).json({
			success: true,
			statuscode: 201,
			message: Array.isArray(payload)
				? `${result.length} tags created successfully.`
				: 'Tag created successfully.',
			data: result,
		})
	} catch (error) {
		if (error.name === 'TagSlugExistsError') {
			return res.status(409).json({
				success: false,
				statusCode: 409,
				message: error.message,
				data: { existingSlugs: error.existingSlugs },
			})
		}

		if (error.code === 11000) {
			return res.status(409).json({
				success: false,
				statusCode: 409,
				message: 'One or more tag slugs already exist.',
				error: error.message,
			})
		}

		if (error.name === 'ValidationError' || error.message.includes('required')) {
			return res.status(400).json({
				success: false,
				statusCode: 400,
				message: error.message || 'Invalid tag payload.',
			})
		}

		return res.status(500).json({
			success: false,
			statusCode: 500,
			message: 'Server error while creating tags.',
			error: error.message,
		})
	}
}

export const updateTag = async (req, res) => {
	try {
		const tag = await updateAdminTag(req.params.id, req.body)
		if (!tag) return res.status(404).json({ success: false, message: 'Tag not found' })
		
		// Record activity: admin updated tag
		try {
			const actorId = req.user?.id || req.session?.user?.id || null
			if (actorId) {
				await recordActivity({
					actorId,
					actorType: 'admin',
					action: 'tag_updated',
					entityType: 'tag',
					entityId: tag.id || tag._id,
					metadata: { name: tag.name },
				})
			}
		} catch (err) {
			console.error('Failed to record activity for tag update', err)
		}
		return res.status(200).json({ success: true, data: tag, message: 'Tag updated successfully' })
	} catch (error) {
		const statusCode = error.message.includes('required') || error.message.includes('already exists') ? 400 : 500
		return res.status(statusCode).json({ success: false, message: error.message || 'Failed to update admin tag' })
	}
}

export const deleteTag = async (req, res) => {
	try {
		const tag = await deleteAdminTag(req.params.id)
		if (!tag) return res.status(404).json({ success: false, message: 'Tag not found' })
		
		// Record activity: admin deleted tag
		try {
			const actorId = req.user?.id || req.session?.user?.id || null
			if (actorId) {
				await recordActivity({
					actorId,
					actorType: 'admin',
					action: 'tag_deleted',
					entityType: 'tag',
					entityId: tag.id || tag._id,
					metadata: { name: tag.name },
				})
			}
		} catch (err) {
			console.error('Failed to record activity for tag delete', err)
		}
		return res.status(200).json({ success: true, data: tag, message: 'Tag deleted successfully' })
	} catch (error) {
		return sendError(res, error, 'Failed to delete admin tag')
	}
}
