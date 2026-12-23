import {
  addCorrection as addCorrectionService, createPost as createPostService, createSpeaker as createSpeakerService,
  getPost as getPostService, listPosts as listPostsService, listSpeakers as listSpeakersService, removePostsBatch as removePostsBatchService,
  publishPost as publishPostService, removePost as removePostService, retractPost as retractPostService,
  makeSpeakerPhotoDefault as makeSpeakerPhotoDefaultService, removeSpeaker as removeSpeakerService, removeSpeakerPhoto as removeSpeakerPhotoService, speakerPhotos as speakerPhotosService, updatePost as updatePostService,
  updateSpeaker as updateSpeakerService, uploadPostImage, uploadSpeakerPhoto as uploadSpeakerPhotoService,
} from '../../services/admin/postService.js'

const replyError = (res, error, fallback) => {
  const code = error?.code
  const status = error?.statusCode || (code === '23505' ? 409 : code === '23503' || code === '22P02' ? 400 : 500)
  return res.status(status).json({ success: false, message: error?.message || fallback, ...(error?.details ? { details: error.details } : {}) })
}

export const listPosts = async (req, res) => {
  try { const result = await listPostsService(req.query); return res.json({ success: true, data: result.posts, pagination: { page: result.page, limit: result.limit, totalItems: result.total, totalPages: Math.ceil(result.total / result.limit) } }) }
  catch (e) { return replyError(res, e, 'Failed to list posts') }
}
export const getPost = async (req, res) => {
  try { const result = await getPostService(req.params.id); return result ? res.json({ success: true, data: result }) : res.status(404).json({ success: false, message: 'Post not found' }) }
  catch (e) { return replyError(res, e, 'Failed to get post') }
}
export const createPost = async (req, res) => {
  try { const result = await createPostService(req.body, req.user?.role); return res.status(201).json({ success: true, data: result }) }
  catch (e) { return replyError(res, e, 'Failed to create post') }
}
export const updatePost = async (req, res) => {
  try { const result = await updatePostService(req.params.id, req.body, req.user?.role); return result ? res.json({ success: true, data: result }) : res.status(404).json({ success: false, message: 'Post not found' }) }
  catch (e) { return replyError(res, e, 'Failed to update post') }
}
export const publishPost = async (req, res) => {
  try { const result = await publishPostService(req.params.id); return result ? res.json({ success: true, data: result }) : res.status(404).json({ success: false, message: 'Post not found' }) }
  catch (e) { return replyError(res, e, 'Failed to publish post') }
}
export const retractPost = async (req, res) => {
  try { const result = await retractPostService(req.params.id); return result ? res.json({ success: true, data: result }) : res.status(404).json({ success: false, message: 'Post not found' }) }
  catch (e) { return replyError(res, e, 'Failed to retract post') }
}
export const deletePost = async (req, res) => {
  try { const result = await removePostService(req.params.id); return result ? res.json({ success: true, data: result }) : res.status(404).json({ success: false, message: 'Post not found' }) }
  catch (e) { return replyError(res, e, 'Failed to delete post') }
}
export const deletePostsBatch = async (req, res) => {
  try { return res.json({ success: true, data: await removePostsBatchService(req.body?.ids) }) }
  catch (e) { return replyError(res, e, 'Failed to delete selected posts') }
}
export const addCorrection = async (req, res) => {
  try { const result = await addCorrectionService(req.params.id, req.body?.note); return result ? res.status(201).json({ success: true, data: result }) : res.status(404).json({ success: false, message: 'Post not found' }) }
  catch (e) { return replyError(res, e, 'Failed to add correction') }
}
export const listSpeakers = async (req, res) => {
  try { const result = await listSpeakersService(req.query); return res.json({ success: true, data: result.speakers, pagination: { page: result.page, limit: result.limit, totalItems: result.total, totalPages: Math.ceil(result.total / result.limit) } }) }
  catch (e) { return replyError(res, e, 'Failed to list speakers') }
}
export const createSpeaker = async (req, res) => {
  try { return res.status(201).json({ success: true, data: await createSpeakerService(req.body) }) }
  catch (e) { return replyError(res, e, 'Failed to create speaker') }
}
export const updateSpeaker = async (req, res) => {
  try { const result = await updateSpeakerService(req.params.id, req.body); return result ? res.json({ success: true, data: result }) : res.status(404).json({ success: false, message: 'Speaker not found' }) }
  catch (e) { return replyError(res, e, 'Failed to update speaker') }
}
export const deleteSpeaker = async (req, res) => {
  try { const result = await removeSpeakerService(req.params.id); return result ? res.json({ success: true, data: result }) : res.status(404).json({ success: false, message: 'Speaker not found' }) }
  catch (e) { return replyError(res, e, 'Failed to delete speaker') }
}
export const listSpeakerPhotos = async (req, res) => {
  try { const result = await speakerPhotosService(req.params.id); return result ? res.json({ success: true, data: result }) : res.status(404).json({ success: false, message: 'Speaker not found' }) }
  catch (e) { return replyError(res, e, 'Failed to list speaker photos') }
}
export const uploadSpeakerPhoto = async (req, res) => {
  try { return res.status(201).json({ success: true, data: await uploadSpeakerPhotoService(req.params.id, req.file, req.body) }) }
  catch (e) { return replyError(res, e, 'Failed to upload speaker photo') }
}
export const setSpeakerDefaultPhoto = async (req, res) => {
  try { return res.json({ success: true, data: await makeSpeakerPhotoDefaultService(req.params.id, req.params.imageId) }) }
  catch (e) { return replyError(res, e, 'Failed to set default speaker photo') }
}
export const deleteSpeakerPhoto = async (req, res) => {
  try { return res.json({ success: true, data: await removeSpeakerPhotoService(req.params.id, req.params.imageId) }) }
  catch (e) { return replyError(res, e, 'Failed to delete speaker photo') }
}
export const uploadImage = (kind) => async (req, res) => {
  try { return res.status(201).json({ success: true, data: await uploadPostImage(kind, req.file, req.body) }) }
  catch (e) { return replyError(res, e, 'Failed to upload image') }
}
