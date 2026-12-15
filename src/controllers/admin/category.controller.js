import {
	createAdminCategory,
	deleteAdminCategory,
	getAdminCategoryById,
	listAdminCategories,
	updateAdminCategory,
	uploadCategoryThumbnail as uploadCategoryThumbnailService,
	listCategoryThumbnailCandidates,
	setCategoryVideoThumbnail,
} from '../../services/admin/category.service.js'
import { recordActivity } from '../../services/admin/activity.service.js'

const sendError = (res, error, message) => res.status(500).json({
	success: false,
	message: error.message || message,
})

export const getCategories = async (req, res) => {
	try {
		const result = await listAdminCategories(req.query)
		return res.status(200).json({ success: true, data: result.categories, pagination: result.pagination })
	} catch (error) {
		return sendError(res, error, 'Failed to fetch admin categories')
	}
}

export const getCategory = async (req, res) => {
	try {
		const category = await getAdminCategoryById(req.params.id)
		if (!category) return res.status(404).json({ success: false, message: 'Category not found' })
		return res.status(200).json({ success: true, data: category })
	} catch (error) {
		return sendError(res, error, 'Failed to fetch admin category')
	}
}

export const getCategoryThumbnailCandidates = async (req, res) => {
	try {
		const result = await listCategoryThumbnailCandidates(req.params.id, req.query)
		if (!result) return res.status(404).json({ success: false, message: 'Category not found' })
		return res.status(200).json({ success: true, data: result })
	} catch (error) {
		return sendError(res, error, 'Failed to fetch category thumbnail candidates')
	}
}

export const uploadCategoryThumbnail = async (req, res) => {
	try {
		if (!req.file) return res.status(400).json({ success: false, message: 'Thumbnail image is required' })
		const category = await uploadCategoryThumbnailService(req.params.id, req.file)
		if (!category) return res.status(404).json({ success: false, message: 'Category not found' })
		return res.status(200).json({ success: true, data: category, message: 'Category thumbnail updated' })
	} catch (error) {
		const statusCode = error.message.includes('Invalid') || error.message.includes('must be') || error.message.includes('does not match') ? 400 : 500
		return res.status(statusCode).json({ success: false, message: error.message || 'Failed to upload category thumbnail' })
	}
}

export const selectCategoryVideoThumbnail = async (req, res) => {
	try {
		const category = await setCategoryVideoThumbnail(req.params.id, req.body?.videoId)
		if (!category) return res.status(404).json({ success: false, message: 'Category not found' })
		return res.status(200).json({ success: true, data: category, message: 'Category thumbnail updated' })
	} catch (error) {
		const statusCode = error.message.includes('Invalid') || error.message.includes('not available') || error.message.includes('does not have') ? 400 : 500
		return res.status(statusCode).json({ success: false, message: error.message || 'Failed to select category video thumbnail' })
	}
}

export const createCategory = async (req, res) => {
	try {
		const category = await createAdminCategory(req.body)
		
		// Record activity: admin created category
		try {
			const actorId = req.user?.id || req.session?.user?.id || null
			if (actorId) {
				await recordActivity({
					actorId,
					actorType: 'admin',
					action: 'category_created',
					entityType: 'category',
					entityId: category.id || category._id,
					metadata: { name: category.name },
				})
			}
		} catch (err) {
			console.error('Failed to record activity for category create', err)
		}
		return res.status(201).json({ success: true, data: category, message: 'Category created successfully' })
	} catch (error) {
		const statusCode = error.message.includes('required') || error.message.includes('already exists') ? 400 : 500
		return res.status(statusCode).json({ success: false, message: error.message || 'Failed to create admin category' })
	}
}

export const updateCategory = async (req, res) => {
	try {
		const category = await updateAdminCategory(req.params.id, req.body)
		if (!category) return res.status(404).json({ success: false, message: 'Category not found' })
		
		// Record activity: admin updated category
		try {
			const actorId = req.user?.id || req.session?.user?.id || null
			if (actorId) {
				await recordActivity({
					actorId,
					actorType: 'admin',
					action: 'category_updated',
					entityType: 'category',
					entityId: category.id || category._id,
					metadata: { name: category.name },
				})
			}
		} catch (err) {
			console.error('Failed to record activity for category update', err)
		}
		return res.status(200).json({ success: true, data: category, message: 'Category updated successfully' })
	} catch (error) {
		const statusCode = error.message.includes('required') || error.message.includes('already exists') ? 400 : 500
		return res.status(statusCode).json({ success: false, message: error.message || 'Failed to update admin category' })
	}
}

export const deleteCategory = async (req, res) => {
	try {
		const category = await deleteAdminCategory(req.params.id)
		if (!category) return res.status(404).json({ success: false, message: 'Category not found' })
		
		// Record activity: admin deleted category
		try {
			const actorId = req.user?.id || req.session?.user?.id || null
			if (actorId) {
				await recordActivity({
					actorId,
					actorType: 'admin',
					action: 'category_deleted',
					entityType: 'category',
					entityId: category.id || category._id,
					metadata: { name: category.name },
				})
			}
		} catch (err) {
			console.error('Failed to record activity for category delete', err)
		}
		return res.status(200).json({ success: true, data: category, message: 'Category deleted successfully' })
	} catch (error) {
		return sendError(res, error, 'Failed to delete admin category')
	}
}
