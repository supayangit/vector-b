import express from 'express'
import multer from 'multer'
import {
  addCorrection, createPost, createSpeaker, deletePost, deletePostsBatch, deleteSpeaker, deleteSpeakerPhoto, getPost, listPosts, listSpeakers,
  listSpeakerPhotos, publishPost, retractPost, setSpeakerDefaultPhoto, updatePost, updateSpeaker, uploadImage, uploadSpeakerPhoto,
} from '../../controllers/admin/post.controller.js'
import {
  deleteVisualAsset, generateFeedThumbnail, generateSocialCards, getVisualAssets,
  retryVisualAsset, selectPrimaryCard, visualAssetEvents,
} from '../../controllers/admin/quoteVisualAsset.controller.js'

const router = express.Router()
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 5 },
  fileFilter: (_req, file, callback) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      const error = new Error('Image must be a JPG, PNG, or WebP file')
      error.code = 'INVALID_NEWS_IMAGE'
      return callback(error)
    }
    callback(null, true)
  },
})
const parseImage = (field) => (req, res, next) => imageUpload.single(field)(req, res, (error) => {
  if (!error) return next()
  const tooLarge = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE'
  return res.status(tooLarge ? 413 : 400).json({ success: false, message: tooLarge ? 'Image must be 8MB or smaller' : error.message || 'Invalid image upload' })
})

router.get('/posts', listPosts)
router.post('/posts', createPost)
router.delete('/posts/batch', deletePostsBatch)
router.post('/posts/:id/publish', publishPost)
router.post('/posts/:id/retract', retractPost)
router.post('/posts/:id/corrections', addCorrection)
router.get('/posts/:id', getPost)
router.patch('/posts/:id', updatePost)
router.delete('/posts/:id', deletePost)
router.get('/posts/:id/visual-assets', getVisualAssets)
router.get('/posts/:id/visual-assets/events', visualAssetEvents)
router.post('/posts/:id/visual-assets/social-cards', generateSocialCards)
router.post('/posts/:id/visual-assets/feed-thumbnail', generateFeedThumbnail)
router.post('/posts/:id/visual-assets/:assetId/retry', retryVisualAsset)
router.put('/posts/:id/visual-assets/:assetId/primary', selectPrimaryCard)
router.delete('/posts/:id/visual-assets/:assetId', deleteVisualAsset)

router.get('/speakers', listSpeakers)
router.post('/speakers', createSpeaker)
router.patch('/speakers/:id', updateSpeaker)
router.delete('/speakers/:id', deleteSpeaker)
router.put('/speakers/:id/photos/:imageId/default', setSpeakerDefaultPhoto)
router.delete('/speakers/:id/photos/:imageId', deleteSpeakerPhoto)
router.get('/speakers/:id/photos', listSpeakerPhotos)
router.post('/speakers/:id/photos', parseImage('image'), uploadSpeakerPhoto)
router.post('/images/context', parseImage('image'), uploadImage('context'))
router.post('/images/card', parseImage('image'), uploadImage('card'))

export default router
