import assert from 'node:assert/strict'
import { closePool, query } from '../config/pg.js'
import { createPgFixtures } from './helpers/pgFixtures.mjs'
import { createCategory } from '../repositories/categoryRepository.js'
import { createTag } from '../repositories/tagRepository.js'
import { createCategory as createAdminCategory, updateCategory as updateAdminCategory, deleteCategory as deleteAdminCategory } from '../controllers/admin/category.controller.js'
import { createTag as createAdminTag, updateTag as updateAdminTag, deleteTag as deleteAdminTag } from '../controllers/admin/tag.controller.js'
import { createVideo as createAdminVideo, updateVideo as updateAdminVideo, deleteVideo as deleteAdminVideo } from '../controllers/admin/video.controller.js'
import { updateUser as updateAdminUser } from '../controllers/admin/user.controller.js'
import { closeRecommendationCache } from '../services/recommendation/recommendationCache.js'

const fixtures = createPgFixtures('admin-activity-id-regression')
const response = () => ({
  statusCode: 200,
  status(code) { this.statusCode = code; return this },
  json(body) { this.body = body; return this },
})
const call = async (handler, req) => {
  const res = response()
  await handler(req, res)
  return res
}
const countActivity = async (actorId, entityId, action) => {
  const { rows } = await query(
    'SELECT count(*)::int AS count FROM admin_activities WHERE actor_user_id=$1 AND entity_id=$2 AND action=$3',
    [actorId, entityId, action],
  )
  return rows[0].count
}

try {
  const admin = await fixtures.admin({ name: 'admin activity actor' })
  const actorReq = { user: { id: admin.id }, session: { user: { id: admin.id } } }

  let res = await call(createAdminCategory, { ...actorReq, body: { name: `${fixtures.prefix} category` } })
  assert.equal(res.statusCode, 201)
  const createdCategoryId = res.body.data.id
  fixtures.track('categories', { id: createdCategoryId })
  assert.equal(await countActivity(admin.id, createdCategoryId, 'category_created'), 1)
  res = await call(updateAdminCategory, { ...actorReq, params: { id: createdCategoryId }, body: { name: `${fixtures.prefix} category updated` } })
  assert.equal(res.statusCode, 200)
  assert.equal(await countActivity(admin.id, createdCategoryId, 'category_updated'), 1)
  const category = await createCategory({ name: `${fixtures.prefix} category for delete`, slug: `${fixtures.prefix}-category-delete` })
  fixtures.track('categories', category)
  const categoryId = category._id
  res = await call(deleteAdminCategory, { ...actorReq, params: { id: categoryId } })
  assert.equal(res.statusCode, 200)
  assert.equal(await countActivity(admin.id, categoryId, 'category_deleted'), 1)

  const tag = await createTag({ name: `${fixtures.prefix} tag`, slug: `${fixtures.prefix}-tag` })
  fixtures.track('tags', tag)
  res = await call(createAdminTag, { ...actorReq, body: { name: `${fixtures.prefix} tag created` } })
  assert.equal(res.statusCode, 201)
  const createdTagId = res.body.data.id
  fixtures.track('tags', { id: createdTagId })
  assert.equal(await countActivity(admin.id, createdTagId, 'tag_created'), 1)
  res = await call(updateAdminTag, { ...actorReq, params: { id: createdTagId }, body: { name: `${fixtures.prefix} tag updated` } })
  assert.equal(res.statusCode, 200)
  assert.equal(await countActivity(admin.id, createdTagId, 'tag_updated'), 1)
  res = await call(deleteAdminTag, { ...actorReq, params: { id: tag._id } })
  assert.equal(res.statusCode, 200)
  assert.equal(await countActivity(admin.id, tag._id, 'tag_deleted'), 1)

  res = await call(createAdminVideo, { ...actorReq, body: {
    title: `${fixtures.prefix} video`, slug: `${fixtures.prefix}-video`, status: 'processing',
    videoUrl: 'https://media.example.invalid/master.m3u8', thumbnailUrl: 'https://media.example.invalid/poster.jpg',
  } })
  assert.equal(res.statusCode, 201)
  const videoId = res.body.data._id || res.body.data.id
  fixtures.track('videos', { id: videoId })
  assert.equal(await countActivity(admin.id, videoId, 'video_uploaded'), 1)
  res = await call(updateAdminVideo, { ...actorReq, params: { id: videoId }, body: { title: `${fixtures.prefix} video updated` } })
  assert.equal(res.statusCode, 200)
  assert.equal(await countActivity(admin.id, videoId, 'video_updated'), 1)
  res = await call(deleteAdminVideo, { ...actorReq, params: { id: videoId } })
  assert.equal(res.statusCode, 200)
  assert.equal(await countActivity(admin.id, videoId, 'video_deleted'), 1)

  const targetUser = await fixtures.user({ name: 'admin activity target user' })
  res = await call(updateAdminUser, { ...actorReq, params: { id: targetUser.id }, body: { isActive: false } })
  assert.equal(res.statusCode, 200)
  assert.equal(await countActivity(admin.id, targetUser.id, 'user_deactivated'), 1)

  console.log('PASS admin activity regression: video/category/tag mutations and user administration write actor/action/target rows')
} finally {
  try { await fixtures.cleanup() } finally {
    try { await closeRecommendationCache() } finally { await closePool() }
  }
}
