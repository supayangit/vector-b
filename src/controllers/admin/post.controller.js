import {
  addCorrection as addCorrectionService, createPost as createPostService, createSpeaker as createSpeakerService,
  getPost as getPostService, listPosts as listPostsService, listSpeakers as listSpeakersService,
  publishPost as publishPostService, removeDraftPost as removeDraftPostService, retractPost as retractPostService,
  speakerPhotos as speakerPhotosService, updatePost as updatePostService, uploadPostImage, uploadSpeakerPhoto as uploadSpeakerPhotoService,
} from '../../services/admin/postService.js'

const replyError = (res, error, fallback) => {
  const code = error?.code
  const status = error?.statusCode || (code === '23505' ? 409 : code === '23503' || code === '22P02' ? 400 : 500)
  return res.status(status).json({ success: false, message: error?.message || fallback })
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
  try { const result = await createPostService(req.body); return res.status(201).json({ success: true, data: result }) }
  catch (e) { return replyError(res, e, 'Failed to create post') }
}
export const updatePost = async (req, res) => {
  try { const result = await updatePostService(req.params.id, req.body); return result ? res.json({ success: true, data: result }) : res.status(404).json({ success: false, message: 'Post not found' }) }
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
  try { const result = await removeDraftPostService(req.params.id); return result ? res.json({ success: true, data: result }) : res.status(404).json({ success: false, message: 'Draft post not found' }) }
  catch (e) { return replyError(res, e, 'Only draft posts can be deleted') }
}
export const addCorrection = async (req, res) => {
  try { const result = await addCorrectionService(req.params.id, req.body?.note); return result ? res.status(201).json({ success: true, data: result }) : res.status(404).json({ success: false, message: 'Post not found' }) }
  catch (e) { return replyError(res, e, 'Failed to add correction') }
}
export const listSpeakers = async (req, res) => {
  try { return res.json({ success: true, data: await listSpeakersService(req.query) }) }
  catch (e) { return replyError(res, e, 'Failed to list speakers') }
}
export const createSpeaker = async (req, res) => {
  try { return res.status(201).json({ success: true, data: await createSpeakerService(req.body) }) }
  catch (e) { return replyError(res, e, 'Failed to create speaker') }
}
export const listSpeakerPhotos = async (req, res) => {
  try { const result = await speakerPhotosService(req.params.id); return result ? res.json({ success: true, data: result }) : res.status(404).json({ success: false, message: 'Speaker not found' }) }
  catch (e) { return replyError(res, e, 'Failed to list speaker photos') }
}
export const uploadSpeakerPhoto = async (req, res) => {
  try { return res.status(201).json({ success: true, data: await uploadSpeakerPhotoService(req.params.id, req.file, req.body) }) }
  catch (e) { return replyError(res, e, 'Failed to upload speaker photo') }
}
export const uploadImage = (kind) => async (req, res) => {
  try { return res.status(201).json({ success: true, data: await uploadPostImage(kind, req.file, req.body) }) }
  catch (e) { return replyError(res, e, 'Failed to upload image') }
}
