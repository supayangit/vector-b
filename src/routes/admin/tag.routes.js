import express from 'express'
import {
	createTag,
	deleteTag,
	getTags,
	getTag,
	updateTag,
} from '../../controllers/admin/tag.controller.js'

const router = express.Router()

router.get('/', getTags)
router.post('/', createTag)
router.get('/:id', getTag)
router.patch('/:id', updateTag)
router.delete('/:id', deleteTag)

export default router
