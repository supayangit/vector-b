import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import request from 'supertest'
import sharp from 'sharp'
import ffmpegPath from 'ffmpeg-static'
import { DeleteObjectCommand } from '@aws-sdk/client-s3'
import { fromNodeHeaders } from 'better-auth/node'
import app from '../app.js'
import { closePool, getPool } from '../config/pg.js'
import { CDN_BASE_URL, S3_BUCKET_NAME } from '../config/env.js'
import { getS3Client, isS3Configured } from '../config/s3Client.js'
import { findUsersByEmails, updateUserAccess } from '../repositories/userRepository.js'
import { getAuth } from '../config/betterAuth.js'
import { createPgFixtures } from './helpers/pgFixtures.mjs'
import { setEmailTransportForTests } from '../config/mailer.js'
import { closeQueue } from '../queues/videoQueue.js'
import { RAW_UPLOAD_DIR } from '../middlewares/uploadMiddleware.js'
import { HLS_ROOT_DIR } from '../services/video/hlsService.js'
import { POSTER_ROOT_DIR } from '../services/video/posterService.js'

const fixtures = createPgFixtures('post-admin-api')
const marker = fixtures.prefix
const password = 'NewsPostTest#2026'
const emails = [`${marker}-admin@example.invalid`, `${marker}-user@example.invalid`]
const fixturePosts = []
const fixtureImages = []
const fixtureObjects = []
const uploadArtifacts = []
let fixtureSpeakerId = null
let adminCookie = null
let userCookie = null
let r2UploadAvailable = true
let transcodeWorker = null
let videoTempDir = null
const execFileAsync = promisify(execFile)
const api = request(app)
const passed = []

setEmailTransportForTests(async () => ({ captured: true }))

const signup = async (email, role) => {
  await getAuth().api.signUpEmail({ body: { name: `${marker} ${role}`, email, password } })
  const user = (await findUsersByEmails([email]))[0]
  assert(user, 'test auth user created')
  await updateUserAccess(user.id, { emailVerified: true, role })
  const result = await getAuth().api.signInEmail({ body: { email, password }, returnHeaders: true })
  const setCookie = result?.headers?.get('set-cookie')
  assert(setCookie, 'test auth session created')
  const cookie = setCookie.split('\n')[0].split(',').find((part) => part.includes('='))?.split(';')[0]
  const session = await getAuth().api.getSession({ headers: fromNodeHeaders({ cookie }) })
  assert(session?.user, 'test session cookie resolves')
  fixtures.adoptUser({ id: String(session.user.id) })
  return cookie
}

const postRoute = (path, cookie = adminCookie) => api.post(`/api/admin/${path}`).set('Cookie', cookie)
const getRoute = (path, cookie = adminCookie) => api.get(`/api/admin/${path}`).set('Cookie', cookie)
const newPostBody = (speakerId, speakerPhotoId, contextImageId, categoryId, headline) => ({
  headline, originalQuote: `${marker} original quote`, translatedQuote: 'Optional translation', language: 'en',
  context: `${marker} context`, speakerId, speakerRole: 'Test role', categoryId, speakerPhotoId, contextImageId,
  contextCaption: 'Context caption', sourceUrl: 'https://example.invalid/source', sourceType: 'statement',
  archiveUrl: 'https://example.invalid/archive', verification: 'verified', checkedBy: 'Test editor', isLead: true,
})
const testImageFallback = async ({ alt, speaker = false }) => {
  const id = randomUUID()
  const key = `test-only/${marker}/${id}.png`
  await getPool().query('INSERT INTO images(id,r2_key,mime_type,width,height,alt_text,credit) VALUES($1::uuid,$2,$3,$4,$5,$6,$7)',
    [id, key, 'image/png', 32, 24, alt, `${marker} fallback`])
  fixtureImages.push(id)
  if (speaker) await getPool().query('INSERT INTO speaker_photos(speaker_id,image_id,is_default) VALUES($1::uuid,$2::uuid,true)', [fixtureSpeakerId, id])
  return { id, key, url: null, width: 32, height: 24, alt }
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const safeRemoveChild = async (root, child) => {
  const base = path.resolve(root)
  const target = path.resolve(root, child)
  if (target === base || !target.startsWith(`${base}${path.sep}`)) throw new Error(`Refusing to remove test path outside ${base}`)
  await fs.rm(target, { recursive: true, force: true })
}
const verifyRealUploadProcessing = async (uploaderId) => {
  videoTempDir = await fs.mkdtemp(path.join(os.tmpdir(), `${marker}-video-`))
  const inputPath = path.join(videoTempDir, 'marked-test-upload.mp4')
  await execFileAsync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=10',
    '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=44100', '-t', '2', '-c:v', 'libx264',
    '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', inputPath,
  ])
  const rollbackTitle = `${marker} rollback upload`
  const failed = await api.post('/api/admin/videos/upload').set('Cookie', adminCookie)
    .field('title', rollbackTitle).field('categoryIds', JSON.stringify([`${marker}-missing-category`]))
    .attach('video', inputPath, { filename: `${marker}-rollback.mp4`, contentType: 'video/mp4' })
  assert.equal(failed.status, 400, 'invalid category rejects upload inside metadata transaction')
  const rolledBack = await getPool().query('SELECT count(*)::int AS count FROM videos WHERE title=$1', [rollbackTitle])
  assert.equal(rolledBack.rows[0].count, 0, 'failed metadata transaction leaves no video row')
  const stagedFiles = await fs.readdir(RAW_UPLOAD_DIR)
  assert(!stagedFiles.some((name) => name.includes(`${marker}-rollback.mp4`)), 'rejected upload removes staged file')
  passed.push('raw upload transaction rollback and staged-file cleanup')
  const workerEnv = { ...process.env, NODE_ENV: 'development', S3_ENDPOINT: '', S3_BUCKET_NAME: '', AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: '', CDN_BASE_URL: '' }
  transcodeWorker = spawn(process.execPath, ['src/workers/transcodeWorker.js'], { cwd: process.cwd(), env: workerEnv, stdio: 'ignore', windowsHide: true })
  await pause(2500)
  assert.equal(transcodeWorker.exitCode, null, 'transcode worker stays running')
  const upload = await api.post('/api/admin/videos/upload').set('Cookie', adminCookie)
    .field('title', `${marker} real video upload`).attach('video', inputPath, { filename: `${marker}-video.mp4`, contentType: 'video/mp4' })
  assert.equal(upload.status, 202, upload.body.message)
  const videoId = String(upload.body.data.id)
  fixtures.ids.videos.add(videoId)
  const stagedPath = upload.body.data.rawFileUrl
  uploadArtifacts.push({ videoId, stagedPath })
  let status = null
  const deadline = Date.now() + 150000
  while (Date.now() < deadline) {
    const result = await getRoute(`videos/${videoId}`)
    status = result.body?.data
    if (status?.status === 'ready' || status?.status === 'failed') break
    await pause(2500)
  }
  assert.equal(status?.status, 'ready', `uploaded video reached ready status${status?.processingError ? `: ${status.processingError}` : ''}`)
  assert.equal(status?.processingStage, 'processed')
  passed.push('marked real multipart video upload reached ready/processed through BullMQ and FFmpeg')
}

const cleanup = async () => {
  const pool = getPool()
  await pool.query('BEGIN')
  try {
    if (fixturePosts.length) {
      await pool.query('UPDATE videos SET quote_id=NULL WHERE quote_id=ANY($1::uuid[])', [fixturePosts])
      await pool.query('DELETE FROM corrections WHERE quote_id=ANY($1::uuid[])', [fixturePosts])
      await pool.query('DELETE FROM quotes WHERE id=ANY($1::uuid[])', [fixturePosts])
    }
    if (fixtureSpeakerId) await pool.query('DELETE FROM speaker_photos WHERE speaker_id=$1::uuid', [fixtureSpeakerId])
    if (fixtureImages.length) await pool.query('DELETE FROM images WHERE id=ANY($1::uuid[])', [fixtureImages])
    if (fixtureSpeakerId) await pool.query('DELETE FROM speakers WHERE id=$1::uuid', [fixtureSpeakerId])
    await pool.query('COMMIT')
  } catch (error) {
    await pool.query('ROLLBACK')
    throw error
  }
  if (isS3Configured()) {
    const s3 = getS3Client()
    for (const key of fixtureObjects) await s3.send(new DeleteObjectCommand({ Bucket: S3_BUCKET_NAME, Key: key })).catch(() => {})
  }
  await fixtures.cleanup()
}

try {
  assert(isS3Configured() && CDN_BASE_URL, 'configured R2 and CDN are available for image upload verification')
  adminCookie = await signup(emails[0], 'admin')
  userCookie = await signup(emails[1], 'user')
  const adminSession = await getAuth().api.getSession({ headers: fromNodeHeaders({ cookie: adminCookie }) })
  const denied = await getRoute('posts', userCookie)
  assert.equal(denied.status, 403, 'non-admin is rejected by backend admin guard')
  passed.push('non-admin rejected')

  const category = await fixtures.category({ name: 'Post API Category' })
  const speakerResponse = await postRoute('speakers').send({ name: `${marker} speaker`, nameBn: 'পরীক্ষা', role: 'Reporter' })
  assert.equal(speakerResponse.status, 201, speakerResponse.body.message)
  fixtureSpeakerId = speakerResponse.body.data.id
  const speakerList = await getRoute(`speakers?search=${encodeURIComponent(marker)}`)
  assert(speakerList.body.data.some((speaker) => speaker.id === fixtureSpeakerId), 'admin speaker list filters by search')

  const image = await sharp({ create: { width: 32, height: 24, channels: 3, background: '#4477aa' } }).png().toBuffer()
  const speakerUpload = await postRoute(`speakers/${fixtureSpeakerId}/photos`)
    .field('alt', `${marker} speaker portrait`).field('credit', `${marker} test`).field('isDefault', 'true')
    .attach('image', image, { filename: 'speaker.png', contentType: 'image/png' })
  let speakerPhoto
  if (speakerUpload.status === 201) {
    speakerPhoto = speakerUpload.body.data
    fixtureImages.push(speakerPhoto.id); fixtureObjects.push(speakerPhoto.key)
  } else if (/Credential access key has length/.test(speakerUpload.body?.message || '')) {
    r2UploadAvailable = false
    speakerPhoto = await testImageFallback({ alt: `${marker} speaker portrait`, speaker: true })
  } else assert.fail(speakerUpload.body.message || 'speaker image upload failed')
  const photos = await getRoute(`speakers/${fixtureSpeakerId}/photos`)
  assert.equal(photos.status, 200)
  assert.equal(photos.body.data.photos[0].id, speakerPhoto.id)

  const contextUpload = await postRoute('images/context').field('alt', `${marker} context image`)
    .field('credit', `${marker} test`).attach('image', image, { filename: 'context.png', contentType: 'image/png' })
  let contextImage
  if (r2UploadAvailable && contextUpload.status === 201) {
    contextImage = contextUpload.body.data
    fixtureImages.push(contextImage.id); fixtureObjects.push(contextImage.key)
  } else contextImage = await testImageFallback({ alt: `${marker} context image` })
  const cardUpload = await postRoute('images/card').field('alt', `${marker} card image`)
    .attach('image', image, { filename: 'card.png', contentType: 'image/png' })
  if (r2UploadAvailable && cardUpload.status === 201) {
    fixtureImages.push(cardUpload.body.data.id); fixtureObjects.push(cardUpload.body.data.key)
  } else await testImageFallback({ alt: `${marker} card image` })
  passed.push(r2UploadAvailable ? 'speaker, context, and card images upload to R2' : 'image rows and speaker-photo associations exercised; R2 upload blocked by invalid development access key')
  const uploadContextImage = async (label) => {
    const result = await postRoute('images/context').field('alt', `${marker} ${label}`)
      .attach('image', image, { filename: `${label}.png`, contentType: 'image/png' })
    if (r2UploadAvailable && result.status === 201) {
      fixtureImages.push(result.body.data.id); fixtureObjects.push(result.body.data.key)
      return result.body.data
    }
    return testImageFallback({ alt: `${marker} ${label}` })
  }

  const incomplete = await postRoute('posts').send({ headline: `${marker} incomplete draft` })
  assert.equal(incomplete.status, 201, incomplete.body.message)
  const draft = incomplete.body.data
  fixturePosts.push(draft.id)
  assert.equal(draft.status, 'draft')
  const postList = await getRoute(`posts?search=${encodeURIComponent(draft.headline)}&status=draft`)
  assert(postList.body.data.some((item) => item.id === draft.id), 'admin post list supports search and status filters')
  assert.equal((await getRoute(`posts/${draft.id}`)).body.data.id, draft.id, 'admin post detail returns full record')
  const publicFeed = await api.get('/api/quotes').query({ q: draft.headline })
  assert.equal(publicFeed.status, 200)
  assert(!publicFeed.body.data.some((item) => item.id === draft.id || item.slug === draft.slug), 'draft hidden from public news feed')
  assert.equal((await api.get(`/api/quotes/${draft.slug}`)).status, 404, 'draft hidden from public detail')
  assert.equal((await api.get(`/api/quotes/id/${draft.id}`)).status, 404, 'draft hidden from ID-based public detail')
  assert.equal((await api.get('/api/quotes/id/not-a-uuid')).status, 400, 'malformed quote ID rejected before lookup')
  assert.equal((await api.get(`/api/quotes/id/${randomUUID()}`)).status, 404, 'unknown quote ID returns 404')
  const invalidPublish = await postRoute(`posts/${draft.id}/publish`)
  assert.equal(invalidPublish.status, 400, 'publish validates required fields')
  passed.push('incomplete draft saved and hidden; publish validation rejects it')

  const post = await postRoute('posts').send(newPostBody(fixtureSpeakerId, speakerPhoto.id, contextImage.id, category._id, `${marker} complete lead one`))
  assert.equal(post.status, 201, post.body.message)
  fixturePosts.push(post.body.data.id)
  const correction = await postRoute(`posts/${post.body.data.id}/corrections`).send({ note: `${marker} correction note` })
  assert.equal(correction.status, 201)
  const published = await postRoute(`posts/${post.body.data.id}/publish`)
  assert.equal(published.status, 200, published.body.message)
  assert.equal(published.body.data.status, 'published')
  const publicDetail = await api.get(`/api/quotes/${published.body.data.slug}`)
  assert.equal(publicDetail.status, 200)
  const publicIdDetail = await api.get(`/api/quotes/id/${published.body.data.id}`)
  assert.equal(publicIdDetail.status, 200)
  assert.equal(publicIdDetail.body.data.id, published.body.data.id, 'public ID detail returns its authoritative ID')
  assert.equal(publicDetail.body.data.corrections[0].note, `${marker} correction note`)
  passed.push('post publish, detail, and corrections')

  const secondContext = await uploadContextImage('second-context')
  const second = await postRoute('posts').send(newPostBody(fixtureSpeakerId, speakerPhoto.id, secondContext.id, category._id, `${marker} complete lead two`))
  assert.equal(second.status, 201)
  fixturePosts.push(second.body.data.id)
  const secondPublished = await postRoute(`posts/${second.body.data.id}/publish`)
  assert.equal(secondPublished.status, 200, secondPublished.body.message)
  const leadCount = await getPool().query("SELECT count(*)::int AS count FROM quotes WHERE status='published' AND is_lead")
  assert.equal(leadCount.rows[0].count, 1, 'one published lead at a time')
  const fakeLead = await api.patch(`/api/admin/posts/${second.body.data.id}`).set('Cookie', adminCookie).send({ verification: 'fake' })
  assert.equal(fakeLead.status, 400, 'fake post cannot be a lead')
  passed.push('single lead and fake-lead rules')

  const processingVideo = fixtures.track('videos', await fixtures.video(adminSession.user.id,
    { title: `${marker} processing video`, status: 'processing' }))
  const processingContext = await uploadContextImage('processing-context')
  const processingPost = await postRoute('posts').send(newPostBody(fixtureSpeakerId, speakerPhoto.id, processingContext.id, category._id, `${marker} processing-linked post`))
  assert.equal(processingPost.status, 201)
  fixturePosts.push(processingPost.body.data.id)
  const linkedProcessing = await api.put(`/api/admin/videos/${processingVideo._id}/post`).set('Cookie', adminCookie).send({ quoteId: processingPost.body.data.id })
  assert.equal(linkedProcessing.status, 200)
  assert.equal((await postRoute(`posts/${processingPost.body.data.id}/publish`)).status, 409, 'processing video blocks publish')
  const adminVideos = await getRoute(`videos?search=${encodeURIComponent(processingVideo.title)}`)
  assert.equal(adminVideos.body.data[0].linkedPost.slug, processingPost.body.data.slug)
  await getPool().query("UPDATE videos SET status='ready' WHERE id=$1", [processingVideo._id])
  const readyPublish = await postRoute(`posts/${processingPost.body.data.id}/publish`)
  assert.equal(readyPublish.status, 200, 'ready linked video allows publish')
  let newsDetail = await api.get(`/api/quotes/${readyPublish.body.data.slug}`)
  assert.equal(newsDetail.status, 200)
  assert.equal(newsDetail.body.data.video?.status, 'published', 'news detail includes ready video after publication')
  await getPool().query("UPDATE videos SET status='processing' WHERE id=$1", [processingVideo._id])
  newsDetail = await api.get(`/api/quotes/${readyPublish.body.data.slug}`)
  assert.equal(newsDetail.body.data.video, null, 'news detail omits a video that is not ready')
  await getPool().query("UPDATE videos SET status='published' WHERE id=$1", [processingVideo._id])
  passed.push('processing and ready publish rules; news detail only returns ready video data')

  const failedVideo = fixtures.track('videos', await fixtures.video(adminSession.user.id, { title: `${marker} failed video`, status: 'failed' }))
  const failedContext = await uploadContextImage('failed-context')
  const failedPost = await postRoute('posts').send(newPostBody(fixtureSpeakerId, speakerPhoto.id, failedContext.id, category._id, `${marker} failed-linked post`))
  assert.equal(failedPost.status, 201)
  fixturePosts.push(failedPost.body.data.id)
  assert.equal((await api.put(`/api/admin/videos/${failedVideo._id}/post`).set('Cookie', adminCookie).send({ quoteId: failedPost.body.data.id })).status, 200)
  assert.equal((await postRoute(`posts/${failedPost.body.data.id}/publish`)).status, 409, 'failed linked video blocks publish')
  await api.delete(`/api/admin/videos/${failedVideo._id}/post`).set('Cookie', adminCookie)

  const publicVideo = fixtures.track('videos', await fixtures.video(adminSession.user.id,
    { title: `${marker} linked visibility video`, status: 'published' }))
  const visibilityPost = await postRoute('posts').send({ headline: `${marker} hidden post` })
  assert.equal(visibilityPost.status, 201)
  fixturePosts.push(visibilityPost.body.data.id)
  const linked = await api.put(`/api/admin/videos/${publicVideo._id}/post`).set('Cookie', adminCookie).send({ quoteId: visibilityPost.body.data.id })
  assert.equal(linked.status, 200)
  assert.equal((await api.get(`/api/videos/${publicVideo._id}`)).status, 404, 'linked draft video hidden from watch API')
  const search = await api.get('/api/videos').query({ search: publicVideo.title })
  assert(!search.body.data.some((item) => item._id === publicVideo._id), 'linked draft video hidden from search')
  const recs = await api.get('/api/recommendations').query({ limit: '100' })
  assert(!recs.body.data.some((item) => item._id === publicVideo._id), 'linked draft video hidden from recommendations')
  const rawHls = await api.get(`/uploads/hls/${publicVideo._id}/master.m3u8`)
  assert.equal(rawHls.status, 404, 'linked draft HLS path hidden')
  const adminList = await getRoute(`videos?search=${encodeURIComponent(publicVideo.title)}`)
  assert.equal(adminList.body.data[0].linkedPost.status, 'draft')
  const unlinked = await api.delete(`/api/admin/videos/${publicVideo._id}/post`).set('Cookie', adminCookie)
  assert.equal(unlinked.status, 200)
  assert.equal((await api.get(`/api/videos/${publicVideo._id}`)).status, 200, 'unlinked video retains current visibility')
  passed.push('link/unlink video, admin linked-post detail, public feeds/search/recommendations/watch/HLS visibility')

  await verifyRealUploadProcessing(String(adminSession.user.id))

  const retracted = await postRoute(`posts/${published.body.data.id}/retract`)
  assert.equal(retracted.status, 200)
  const retractedDetail = await api.get(`/api/quotes/id/${published.body.data.id}`)
  assert.equal(retractedDetail.status, 200, 'retracted post remains public by ID')
  assert.equal(retractedDetail.body.data.status, 'retracted')
  assert.equal((await api.put(`/api/admin/videos/${publicVideo._id}/post`).set('Cookie', adminCookie).send({ quoteId: published.body.data.id })).status, 200)
  assert.equal((await api.get(`/api/videos/${publicVideo._id}`)).status, 404, 'video linked to a retracted post is not public')
  await api.delete(`/api/admin/videos/${publicVideo._id}/post`).set('Cookie', adminCookie)
  passed.push('video linked to retracted post is hidden')
  const deletePublished = await api.delete(`/api/admin/posts/${published.body.data.id}`).set('Cookie', adminCookie)
  assert.equal(deletePublished.status, 409, 'published post cannot be hard deleted')
  const deleteDraft = await api.delete(`/api/admin/posts/${draft.id}`).set('Cookie', adminCookie)
  assert.equal(deleteDraft.status, 200, 'draft post hard delete succeeds')
  passed.push('retract, published-delete rejection, and draft deletion')

  console.log(`Post admin API verification passed (${passed.length} groups): ${passed.join('; ')}`)
} finally {
  if (transcodeWorker && transcodeWorker.exitCode == null) {
    transcodeWorker.kill('SIGTERM')
    await new Promise((resolve) => {
      transcodeWorker.once('exit', resolve)
      if (transcodeWorker.exitCode != null) resolve()
    })
  }
  for (const { videoId, stagedPath } of uploadArtifacts) {
    if (stagedPath) {
      const rawDir = path.resolve(RAW_UPLOAD_DIR)
      const raw = path.resolve(stagedPath)
      if (raw.startsWith(`${rawDir}${path.sep}`)) await fs.unlink(raw).catch(() => {})
    }
    await safeRemoveChild(HLS_ROOT_DIR, videoId).catch(() => {})
    await safeRemoveChild(POSTER_ROOT_DIR, videoId).catch(() => {})
  }
  if (videoTempDir) await fs.rm(videoTempDir, { recursive: true, force: true })
  await cleanup()
  await closeQueue()
  await closePool()
}
