import { randomUUID } from 'node:crypto'
import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import sharp from 'sharp'
import { withTransaction } from '../../config/pg.js'
import { CDN_BASE_URL, S3_BUCKET_NAME } from '../../config/env.js'
import { getS3Client } from '../../config/s3Client.js'
import {
  addPostCorrection, attachSpeakerPhoto, clearPublishedLead, createAdminSpeaker, deletePost as deletePostRecord, deleteSpeakerPhoto,
  deletePosts as deletePostRecords, deleteAdminSpeakerIfUnused, getAdminPostById, getExistingPostSlug, getLinkedVideo, getSpeakerById, insertImage, listAdminPosts,
  lockLeadStory, lockPostsForBatchDelete,
  listAdminSpeakers, listSpeakerPhotos, lockPost, savePost, setPostStatus, setSpeakerDefaultPhoto, setVideoQuoteId, updateAdminSpeaker,
} from '../../repositories/postRepository.js'
import { getVideoById } from '../../repositories/videoRepository.js'
import { slugify } from './video/utils.js'
import { isAdminRole } from '../../middlewares/authMiddleware.js'
import { normalizeQuoteText } from '../../utils/quoteText.js'

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode, name: 'ValidationError' })
const withImageUrl = (image) => image ? ({ ...image, url: CDN_BASE_URL ? `${CDN_BASE_URL.replace(/\/+$/, '')}/${image.key}` : null }) : null
const presentPost = (post) => post ? ({ ...post,
  speaker_photo: withImageUrl(post.speaker_photo), context_photo: withImageUrl(post.context_photo), card_image: withImageUrl(post.card_image),
}) : null
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const cleanText = (value, field, { max = 10000, nullable = true } = {}) => {
  if (value == null || String(value).trim() === '') {
    if (!nullable) throw fail(`${field} is required`)
    return null
  }
  const text = String(value).trim()
  if (text.length > max) throw fail(`${field} must be ${max} characters or fewer`)
  return text
}
const REVIEWER_LABELS = { admin: 'Admin', administrator: 'Administrator', superadmin: 'Super Admin' }
const reviewedBy = (role, state) => state === 'reported' ? 'Not yet checked' : `${REVIEWER_LABELS[String(role || '').toLowerCase()] || 'Admin'}, News Desk`
const requireReviewer = (role) => {
  if (!isAdminRole(role)) throw fail('Your role cannot review posts', 403)
}
const assertLeadEligible = ({ status, verification }) => {
  if (status !== 'published') throw fail('Only published posts can become the active lead story', 409)
  if (verification === 'fake') throw fail('A fake post cannot be a lead story', 409)
}
const switchPublishedLead = async (postId, eligibleState, client) => {
  assertLeadEligible(eligibleState)
  await clearPublishedLead(postId, client)
}
const validUuid = (value, field, { nullable = true } = {}) => {
  if (value == null || value === '') {
    if (!nullable) throw fail(`${field} is required`)
    return null
  }
  const text = String(value)
  if (!uuidPattern.test(text)) throw fail(`${field} must be a valid UUID`)
  return text
}
const validUrl = (value, field) => {
  const text = cleanText(value, field, { max: 2000 })
  if (text == null) return null
  try {
    const parsed = new URL(text)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error()
  } catch { throw fail(`${field} must be an HTTP or HTTPS URL`) }
  return text
}
const cleanTagIds = (values) => {
  if (values == null) return []
  if (!Array.isArray(values)) throw fail('tagIds must be an array')
  return [...new Set(values.map((id) => cleanText(id, 'tagId', { max: 200, nullable: false })))].slice(0, 50)
}

const parsePostInput = (payload = {}, { partial = false } = {}) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw fail('Post body must be an object')
  const input = {}
  const field = (api, key, parser) => {
    if (!partial || Object.hasOwn(payload, api)) input[key] = parser(payload[api])
  }
  field('headline', 'headline', (v) => cleanText(v, 'headline', { max: 500 }))
  field('originalQuote', 'originalQuote', (v) => normalizeQuoteText(cleanText(v, 'originalQuote', { max: 12000 })))
  field('translatedQuote', 'translatedQuote', (v) => normalizeQuoteText(cleanText(v, 'translatedQuote', { max: 12000 })))
  field('language', 'language', (v) => cleanText(v, 'language', { max: 64 }))
  field('context', 'context', (v) => normalizeQuoteText(cleanText(v, 'context', { max: 12000 })))
  field('speakerId', 'speakerId', (v) => validUuid(v, 'speakerId'))
  field('speakerRole', 'speakerRole', (v) => cleanText(v, 'speakerRole', { max: 300 }))
  field('categoryId', 'categoryId', (v) => cleanText(v, 'categoryId', { max: 200 }))
  field('speakerPhotoId', 'speakerPhotoId', (v) => validUuid(v, 'speakerPhotoId'))
  field('contextImageId', 'contextImageId', (v) => validUuid(v, 'contextImageId'))
  field('cardImageId', 'cardImageId', (v) => validUuid(v, 'cardImageId'))
  field('articleCompositeLayout', 'articleCompositeLayout', (v) => {
    const allowed = ['editorial-split', 'portrait-overlay', 'dual-frame']
    if (v == null || v === '') return 'editorial-split'
    if (!allowed.includes(v)) throw fail('articleCompositeLayout is not supported')
    return v
  })
  field('feedThumbnailImageId', 'feedThumbnailImageId', (v) => validUuid(v, 'feedThumbnailImageId'))
  field('contextCaption', 'contextCaption', (v) => normalizeQuoteText(cleanText(v, 'contextCaption', { max: 1000 })))
  field('saidAt', 'saidAt', (v) => {
    if (v == null || v === '') return null
    const d = new Date(v)
    if (Number.isNaN(d.getTime())) throw fail('saidAt must be a valid date')
    return d
  })
  field('saidWhere', 'saidWhere', (v) => cleanText(v, 'saidWhere', { max: 1000 }))
  field('sourceUrl', 'sourceUrl', (v) => validUrl(v, 'sourceUrl'))
  field('sourceType', 'sourceType', (v) => {
    const value = cleanText(v, 'sourceType', { max: 40 })
    const allowed = ['video', 'audio', 'statement', 'social_post', 'interview', 'other_outlet']
    if (value != null && !allowed.includes(value)) throw fail('sourceType is invalid')
    return value
  })
  field('archiveUrl', 'archiveUrl', (v) => validUrl(v, 'archiveUrl'))
  field('slugManuallyEdited', 'slugManuallyEdited', (v) => {
    if (v == null) return false
    if (v === true || v === 'true') return true
    if (v === false || v === 'false') return false
    throw fail('slugManuallyEdited must be a boolean')
  })
  field('verification', 'verification', (v) => {
    const value = cleanText(v, 'verification', { max: 30 }) ?? 'reported'
    if (!['verified', 'reported', 'fake'].includes(value)) throw fail('verification is invalid')
    return value
  })
  if (!partial || Object.hasOwn(payload, 'isLead')) {
    input.isLead = payload.isLead === true || payload.isLead === 'true'
    if (payload.isLead != null && ![true, false, 'true', 'false'].includes(payload.isLead)) throw fail('isLead must be a boolean')
  }
  if (!partial || Object.hasOwn(payload, 'tagIds')) input.tagIds = cleanTagIds(payload.tagIds)
  if (Object.hasOwn(payload, 'slug')) {
    const slug = cleanText(payload.slug, 'slug', { max: 200 })
    if (slug) input.slug = slugify(slug)
  }
  if (input.isLead && input.verification === 'fake') throw fail('A fake post cannot be a lead story')
  return input
}

const createUniqueSlug = async (headline, executor, exceptId = null) => {
  const base = slugify(headline || 'post') || 'post'
  let slug = base
  for (let i = 1; await getExistingPostSlug(slug, executor, exceptId); i += 1) slug = `${base}-${i}`
  return slug
}

const requireSpeakerPhotoFor = async (speakerId, photoId, executor) => {
  if (speakerId == null || photoId == null) return
  const { rows } = await executor.query('SELECT 1 FROM speaker_photos WHERE speaker_id=$1::uuid AND image_id=$2::uuid', [speakerId, photoId])
  if (!rows.length) throw fail('Speaker photo does not belong to the selected speaker')
}

const merged = (existing, input) => ({
  slug: input.slug ?? existing.slug,
  slugManuallyEdited: Object.hasOwn(input, 'slugManuallyEdited') ? input.slugManuallyEdited : existing.slug_manually_edited,
  headline: input.headline ?? existing.headline,
  originalQuote: input.originalQuote ?? existing.quote_original,
  translatedQuote: Object.hasOwn(input, 'translatedQuote') ? input.translatedQuote : existing.translated_quote,
  language: Object.hasOwn(input, 'language') ? input.language : existing.original_lang,
  context: Object.hasOwn(input, 'context') ? input.context : existing.context,
  speakerId: Object.hasOwn(input, 'speakerId') ? input.speakerId : existing.speaker_id,
  speakerRole: Object.hasOwn(input, 'speakerRole') ? input.speakerRole : existing.speaker_role,
  categoryId: Object.hasOwn(input, 'categoryId') ? input.categoryId : existing.category_id,
  speakerPhotoId: Object.hasOwn(input, 'speakerPhotoId') ? input.speakerPhotoId : existing.speaker_photo_id,
  contextImageId: Object.hasOwn(input, 'contextImageId') ? input.contextImageId : existing.context_image_id,
  contextCaption: Object.hasOwn(input, 'contextCaption') ? input.contextCaption : existing.context_caption,
  cardImageId: Object.hasOwn(input, 'cardImageId') ? input.cardImageId : existing.card_image_id,
  articleCompositeLayout: Object.hasOwn(input, 'articleCompositeLayout') ? input.articleCompositeLayout : existing.article_composite_layout,
  feedThumbnailImageId: Object.hasOwn(input, 'feedThumbnailImageId') ? input.feedThumbnailImageId : existing.feed_thumbnail_image_id,
  saidAt: Object.hasOwn(input, 'saidAt') ? input.saidAt : existing.said_at,
  saidWhere: Object.hasOwn(input, 'saidWhere') ? input.saidWhere : existing.said_where,
  sourceUrl: Object.hasOwn(input, 'sourceUrl') ? input.sourceUrl : existing.source_url,
  sourceType: Object.hasOwn(input, 'sourceType') ? input.sourceType : existing.source_type,
  archiveUrl: Object.hasOwn(input, 'archiveUrl') ? input.archiveUrl : existing.archive_url,
  verification: input.verification ?? existing.verification,
  checkedBy: existing.checked_by,
  isLead: input.isLead ?? existing.is_lead,
  status: existing.status,
  publishedAt: existing.published_at,
  tagIds: input.tagIds,
})

export const listPosts = async (filters) => {
  const result = await listAdminPosts(filters)
  return { ...result, posts: result.posts.map(presentPost) }
}
export const getPost = async (id) => {
  const postId = validUuid(id, 'postId', { nullable: false })
  return presentPost(await getAdminPostById(postId))
}

export const createPost = async (payload, actorRole) => {
  requireReviewer(actorRole)
  const input = parsePostInput(payload)
  if (!Object.hasOwn(payload, 'language')) input.language = 'en'
  if (!Object.hasOwn(payload, 'verification')) input.verification = 'verified'
  input.checkedBy = reviewedBy(String(actorRole).toLowerCase(), input.verification)
  if (!input.slugManuallyEdited || !input.slug) {
    input.slug = await createUniqueSlug(input.headline)
    input.slugManuallyEdited = false
  } else if (await getExistingPostSlug(input.slug)) throw fail('This slug is already in use', 409)
  input.status = 'draft'
  input.publishedAt = null
  input.isLead = Boolean(input.isLead)
  return withTransaction(async (client) => {
    await lockLeadStory(client)
    await requireSpeakerPhotoFor(input.speakerId, input.speakerPhotoId, client)
    return presentPost(await savePost(input, client))
  })
}

export const updatePost = async (id, payload, actorRole) => {
  const postId = validUuid(id, 'postId', { nullable: false })
  const input = parsePostInput(payload, { partial: true })
  return withTransaction(async (client) => {
    await lockLeadStory(client)
    const current = await lockPost(postId, client)
    if (!current) return null
    const values = merged(current, input)
    if (current.status === 'published') {
      if (Object.hasOwn(input, 'slug') && input.slug !== current.slug) throw fail('Published post slugs cannot be changed', 409)
      values.slug = current.slug
      values.slugManuallyEdited = current.slug_manually_edited
    } else if (!values.slugManuallyEdited && (
      (Object.hasOwn(input, 'headline') && input.headline !== current.headline) ||
      (Object.hasOwn(input, 'slugManuallyEdited') && input.slugManuallyEdited !== current.slug_manually_edited) ||
      (Object.hasOwn(input, 'slug') && input.slug !== current.slug)
    )) {
      values.slug = await createUniqueSlug(values.headline, client, postId)
    } else if (values.slug !== current.slug && await getExistingPostSlug(values.slug, client, postId)) {
      throw fail('This slug is already in use', 409)
    }
    if (Object.hasOwn(input, 'verification') && input.verification !== current.verification) {
      requireReviewer(actorRole)
      values.checkedBy = reviewedBy(String(actorRole).toLowerCase(), input.verification)
    } else values.checkedBy = current.checked_by
    if (current.status === 'published') assertPublishFields(values)
    await requireSpeakerPhotoFor(values.speakerId, values.speakerPhotoId, client)
    if (values.isLead && values.verification === 'fake') throw fail('A fake post cannot be a lead story')
    if (values.isLead && current.status === 'retracted') assertLeadEligible(values)
    if (values.isLead && current.status === 'published') await switchPublishedLead(postId, values, client)
    return presentPost(await savePost(values, client, postId))
  })
}

const PUBLISH_REQUIRED = [
  ['speakerId','speaker'], ['speakerPhotoId','speaker photo'], ['contextImageId','context photo'],
  ['headline','headline'], ['originalQuote','original quote'], ['language','language'],
  ['context','context'], ['categoryId','category'], ['sourceUrl','source URL'],
  ['checkedBy','checked by'], ['verification','verification'],
]
const assertPublishFields = (values) => {
  const missing = PUBLISH_REQUIRED.filter(([key]) => values[key] == null || String(values[key]).trim() === '').map(([, label]) => label)
  if (missing.length) throw fail(`Cannot publish: missing ${missing.join(', ')}`)
}

export const publishPost = async (id) => {
  const postId = validUuid(id, 'postId', { nullable: false })
  return withTransaction(async (client) => {
    await lockLeadStory(client)
    const current = await lockPost(postId, client)
    if (!current) return null
    if (current.status === 'retracted') throw fail('A retracted post cannot be republished', 409)
    if (current.status === 'published') return presentPost(await getAdminPostById(postId, client))
    const currentFields = {
      speakerId: current.speaker_id, speakerPhotoId: current.speaker_photo_id, contextImageId: current.context_image_id,
      headline: current.headline, originalQuote: current.quote_original, language: current.original_lang,
      context: current.context, categoryId: current.category_id, sourceUrl: current.source_url,
      checkedBy: current.checked_by, verification: current.verification,
    }
    assertPublishFields(currentFields)
    if (current.verification === 'fake' && current.is_lead) throw fail('A fake post cannot be a lead story')
    await requireSpeakerPhotoFor(current.speaker_id, current.speaker_photo_id, client)
    const linked = await getLinkedVideo(postId, client)
    if (linked && !['ready', 'published'].includes(linked.status)) throw fail(`Cannot publish while the linked video is ${linked.status}`, 409)
    if (current.is_lead) await switchPublishedLead(postId, { status: 'published', verification: current.verification }, client)
    if (linked?.status === 'ready') await client.query("UPDATE videos SET status='published',updated_at=now() WHERE id=(SELECT id FROM videos WHERE quote_id=$1::uuid)", [postId])
    return presentPost(await setPostStatus(postId, { status: 'published', publishedAt: new Date(), isLead: current.is_lead }, client))
  })
}

export const retractPost = async (id) => {
  const postId = validUuid(id, 'postId', { nullable: false })
  return withTransaction(async (client) => {
    await lockLeadStory(client)
    const current = await lockPost(postId, client)
    if (!current) return null
    if (current.status !== 'published') throw fail('Only a published post can be retracted', 409)
    return presentPost(await setPostStatus(postId, { status: 'retracted', publishedAt: current.published_at, isLead: false }, client))
  })
}

export const removePost = async (id) => {
  const postId = validUuid(id, 'postId', { nullable: false })
  return withTransaction(async (client) => {
    await lockLeadStory(client)
    const current = await lockPost(postId, client)
    if (!current) return null
    const result = await deletePostRecord(postId, client)
    if (result) await client.query('UPDATE videos SET quote_id=NULL,updated_at=now() WHERE quote_id=$1::uuid', [postId])
    return result
  })
}

export const removePostsBatch = async (ids) => {
  if (!Array.isArray(ids)) throw fail('ids must be an array')
  if (ids.length === 0) throw fail('Select at least one post to delete')
  if (ids.length > 100) throw fail('A maximum of 100 posts can be deleted at once')
  const normalizedIds = ids.map((id, index) => validUuid(id, `ids[${index}]`, { nullable: false }))
  if (new Set(normalizedIds).size !== normalizedIds.length) throw fail('Duplicate post IDs are not allowed')

  return withTransaction(async (client) => {
    await lockLeadStory(client)
    const rows = await lockPostsForBatchDelete(normalizedIds, client)
    const foundIds = new Set(rows.map((row) => String(row.id)))
    const missingIds = normalizedIds.filter((id) => !foundIds.has(id))
    if (missingIds.length) {
      throw Object.assign(fail('One or more selected posts no longer exist', 404), { details: { missingIds } })
    }
    await client.query('UPDATE videos SET quote_id=NULL,updated_at=now() WHERE quote_id=ANY($1::uuid[])', [normalizedIds])
    const deletedIds = await deletePostRecords(normalizedIds, client)
    if (deletedIds.length !== normalizedIds.length) throw fail('The selected posts changed while deletion was in progress', 409)
    return { deletedIds, count: deletedIds.length }
  })
}

export const addCorrection = async (id, note) => {
  const postId = validUuid(id, 'postId', { nullable: false })
  const cleanNote = cleanText(note, 'note', { max: 5000, nullable: false })
  return addPostCorrection(postId, cleanNote)
}

const presentSpeaker = (speaker) => ({
  ...speaker, photos: (speaker.photos || []).map((photo) => ({ ...photo, url: CDN_BASE_URL ? `${CDN_BASE_URL.replace(/\/+$/, '')}/${photo.key}` : null })),
})
export const listSpeakers = async (filters) => {
  const result = await listAdminSpeakers(filters)
  return { ...result, speakers: result.speakers.map(presentSpeaker) }
}
const parseSpeaker = (payload = {}, existingId = null) => {
  const name = cleanText(payload.name, 'name', { max: 300, nullable: false })
  const nameBn = cleanText(payload.nameBn, 'nameBn', { max: 300 })
  const role = cleanText(payload.role, 'role', { max: 300 })
  const slug = slugify(cleanText(payload.slug, 'slug', { max: 200 }) || name)
  if (!slug) throw fail('slug is required')
  return { id: existingId || randomUUID(), slug, name, nameBn, role }
}
export const createSpeaker = async (payload = {}) => presentSpeaker(await createAdminSpeaker(parseSpeaker(payload)))
export const updateSpeaker = async (speakerId, payload = {}) => {
  const id = validUuid(speakerId, 'speakerId', { nullable: false })
  if (!(await getSpeakerById(id))) return null
  return presentSpeaker(await updateAdminSpeaker(parseSpeaker(payload, id)))
}
export const removeSpeaker = async (speakerId) => {
  const id = validUuid(speakerId, 'speakerId', { nullable: false })
  return withTransaction(async (client) => {
    const result = await deleteAdminSpeakerIfUnused(id, client)
    if (result?.blocked) throw fail('This speaker cannot be deleted because one or more quotes use this speaker.', 409)
    return result
  })
}
export const speakerPhotos = async (speakerId) => {
  const id = validUuid(speakerId, 'speakerId', { nullable: false })
  const speaker = await getSpeakerById(id)
  if (!speaker) return null
  return { speaker, photos: (await listSpeakerPhotos(id)).map((photo) => ({ ...photo, url: CDN_BASE_URL ? `${CDN_BASE_URL.replace(/\/+$/, '')}/${photo.key}` : null })) }
}
export const makeSpeakerPhotoDefault = async (speakerId, imageId) => {
  const id = validUuid(speakerId, 'speakerId', { nullable: false })
  const photoId = validUuid(imageId, 'imageId', { nullable: false })
  const changed = await withTransaction((client) => setSpeakerDefaultPhoto(id, photoId, client))
  if (!changed) throw fail('The selected photo does not belong to this speaker')
  return (await speakerPhotos(id))
}
export const removeSpeakerPhoto = async (speakerId, imageId) => {
  const id = validUuid(speakerId, 'speakerId', { nullable: false })
  const photoId = validUuid(imageId, 'imageId', { nullable: false })
  let result
  try { result = await withTransaction((client) => deleteSpeakerPhoto(id, photoId, client)) }
  catch (error) {
    if (error?.code === '23503') throw fail('This photo became referenced by a quote and cannot be removed.', 409)
    throw error
  }
  if (!result) throw fail('Speaker photo was not found for this speaker', 404)
  if (result.blocked) throw fail('This photo is selected by an existing quote and cannot be removed without changing that quote.', 409)
  return { ...result, ...(await speakerPhotos(id)) }
}

const allowedImages = new Map([
  ['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp'],
])
const imageStorage = () => {
  const s3 = getS3Client()
  if (!s3 || !S3_BUCKET_NAME || !CDN_BASE_URL) throw Object.assign(new Error('R2 image storage is not configured'), { statusCode: 503 })
  return s3
}
const storeNewsImage = async (file, kind, { speakerId = null, alt = '', credit = '', license = null, isDefault = false } = {}) => {
  if (!file?.buffer?.length) throw fail('Image file is required')
  const extension = allowedImages.get(file.mimetype)
  if (!extension) throw fail('Image must be a JPG, PNG, or WebP file')
  let metadata
  try { metadata = await sharp(file.buffer, { limitInputPixels: 40000000 }).metadata() }
  catch { throw fail('Image file is invalid') }
  if (!metadata.width || !metadata.height || metadata.format !== (extension === 'jpg' ? 'jpeg' : extension)) throw fail('Image content does not match its file type')
  const imageAlt = cleanText(alt, 'alt', { max: 500, nullable: false })
  const imageCredit = cleanText(credit, 'credit', { max: 500 }) ?? ''
  const imageLicense = cleanText(license, 'license', { max: 200 })
  const id = randomUUID()
  const key = speakerId ? `news/speakers/${speakerId}/${id}.${extension}` : `news/${kind}/${id}.${extension}`
  const s3 = imageStorage()
  await s3.send(new PutObjectCommand({ Bucket: S3_BUCKET_NAME, Key: key, Body: file.buffer, ContentType: file.mimetype, CacheControl: 'public, max-age=31536000, immutable' }))
  try {
    return await withTransaction(async (client) => {
      if (speakerId && !(await getSpeakerById(speakerId, client))) throw Object.assign(new Error('Speaker not found'), { statusCode: 404 })
      const image = await insertImage({ id, key, mimeType: file.mimetype, width: metadata.width, height: metadata.height, alt: imageAlt, credit: imageCredit, license: imageLicense }, client)
      if (speakerId) await attachSpeakerPhoto(speakerId, id, Boolean(isDefault), client)
      return { ...image, url: `${CDN_BASE_URL.replace(/\/+$/, '')}/${key}`, ...(speakerId ? { speakerId, isDefault: Boolean(isDefault) } : {}) }
    })
  } catch (error) {
    await s3.send(new DeleteObjectCommand({ Bucket: S3_BUCKET_NAME, Key: key })).catch((cleanupError) => console.error('[adminPost] image rollback cleanup failed:', cleanupError.message))
    throw error
  }
}

export const uploadSpeakerPhoto = async (speakerId, file, metadata) => storeNewsImage(file, 'speaker', { ...metadata, speakerId: validUuid(speakerId, 'speakerId', { nullable: false }), isDefault: true })
export const uploadPostImage = async (kind, file, metadata) => {
  if (!['context', 'card'].includes(kind)) throw fail('Image type must be context or card')
  return storeNewsImage(file, kind, metadata)
}

export const linkVideoToPost = async (videoId, quoteId) => {
  const vid = cleanText(videoId, 'videoId', { max: 100, nullable: false })
  const pid = validUuid(quoteId, 'postId', { nullable: false })
  return withTransaction(async (client) => {
    if (!(await getAdminPostById(pid, client))) return null
    const video = await getVideoById(vid, client)
    if (!video) return null
    await setVideoQuoteId(vid, pid, client)
    return { videoId: vid, post: await getAdminPostById(pid, client) }
  })
}

export const unlinkVideoFromPost = async (videoId) => {
  const vid = cleanText(videoId, 'videoId', { max: 100, nullable: false })
  return withTransaction(async (client) => {
    const result = await client.query('UPDATE videos SET quote_id=NULL,updated_at=now() WHERE id=$1 RETURNING id', [vid])
    return result.rows[0] ? { videoId: vid, post: null } : null
  })
}
