import express from 'express'
import multer from 'multer'
import {
	createCategory,
	deleteCategory,
	getCategories,
	getCategory,
	updateCategory,
	getCategoryThumbnailCandidates,
	uploadCategoryThumbnail,
	selectCategoryVideoThumbnail,
} from '../../controllers/admin/category.controller.js'

const router = express.Router()

const categoryThumbnailUpload = multer({
	storage: multer.memoryStorage(),
	limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 2 },
	fileFilter: (_req, file, callback) => {
		if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
			const error = new Error('Thumbnail must be a JPG, PNG, or WebP image')
			error.code = 'INVALID_CATEGORY_THUMBNAIL'
			return callback(error)
		}
		callback(null, true)
	},
})

const handleCategoryThumbnailUpload = (req, res, next) => {
	categoryThumbnailUpload.single('thumbnail')(req, res, (error) => {
		if (!error) return next()
		const isTooLarge = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE'
		return res.status(isTooLarge ? 413 : 400).json({
			success: false,
			message: isTooLarge ? 'Thumbnail image must be 5MB or smaller' : error.message || 'Invalid thumbnail upload',
		})
	})
}

router.get('/', getCategories)
router.post('/', createCategory)
router.get('/:id/thumbnail-candidates', getCategoryThumbnailCandidates)
router.post('/:id/thumbnail/upload', handleCategoryThumbnailUpload, uploadCategoryThumbnail)
router.put('/:id/thumbnail/video', selectCategoryVideoThumbnail)
router.get('/:id', getCategory)
router.patch('/:id', updateCategory)
router.delete('/:id', deleteCategory)

export default router
