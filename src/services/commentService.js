import query from './comment/commentQueryService.js'
import mutation from './comment/commentMutationService.js'
import likeService from './comment/commentLikeService.js'
import serializer from './comment/commentSerializer.js'
import cursor from './comment/commentCursor.js'
import validation from './comment/commentValidation.js'

export const getCommentsByVideoId = query.getCommentsByVideoId
export const createComment = mutation.createComment
export const deleteComment = mutation.deleteComment
export const likeComment = likeService.likeComment
export const unlikeComment = likeService.unlikeComment
export const serializeComments = serializer.serializeComments
export const parseCursor = cursor.parseCursor
export const buildCursor = cursor.buildCursor
export const isValidCommentId = validation.isValidCommentId
export const normalizeId = validation.normalizeId
export const normalizeText = validation.normalizeText
export const serviceError = validation.serviceError

export default { getCommentsByVideoId, createComment, deleteComment, likeComment, unlikeComment }
