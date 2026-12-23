import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { Readable } from 'node:stream'
import { closePool, getPool } from '../config/pg.js'
import { createSocialCardDownloadController } from '../controllers/quoteSocialCardDownloadController.js'
import { getPublishedReadySocialCardDownload } from '../repositories/quoteSocialCardDownloadRepository.js'
import { getSocialCardDownload, makeSocialCardDownloadMetadata } from '../services/quoteSocialCardDownloadService.js'

const marker = `social-card-download-${randomUUID()}`

test('download metadata supports image MIME types and sanitizes the attachment filename', async () => {
  const expected = new Map([
    ['image/webp', 'webp'], ['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/avif', 'avif'],
  ])
  for (const [mimeType, extension] of expected) {
    const result = makeSocialCardDownloadMetadata({ slug: '../My News! post', templateId: 'layered-portrait', mimeType })
    assert.equal(result.mimeType, mimeType)
    assert.equal(result.filename, `my-news-post-layered-portrait.${extension}`)
    assert.doesNotMatch(result.filename, /[\\/\r\n]/)
  }
  assert.throws(() => makeSocialCardDownloadMetadata({ slug: 'story', templateId: 'signature-design', mimeType: 'image/svg+xml' }), { statusCode: 415 })
  await assert.rejects(getSocialCardDownload({ quoteId: 'bad', assetId: randomUUID() }), { statusCode: 400 })
  await assert.rejects(getSocialCardDownload({ quoteId: randomUUID(), assetId: 'bad' }), { statusCode: 400 })
})

test('attachment controller streams files and maps missing and failed storage responses', async () => {
  const file = Buffer.from('safe image bytes')
  let mode = 'ready'
  const app = express()
  app.get('/quotes/:id/social-cards/:assetId/download', createSocialCardDownloadController({
    getAsset: async () => {
      if (mode === 'unavailable') throw Object.assign(new Error('Ready social card not found'), { statusCode: 404 })
      return { key: 'private/r2/key', mimeType: 'image/webp', filename: 'story-signature-design.webp' }
    },
    getObject: async () => {
      if (mode === 'missing') throw Object.assign(new Error('no object'), { name: 'NoSuchKey' })
      if (mode === 'storage-down') throw new Error('storage unavailable')
      if (mode === 'not-configured') throw Object.assign(new Error('not configured'), { statusCode: 503 })
      return { Body: Readable.from([file]), ContentLength: file.length }
    },
  }))

  const download = () => request(app).get(`/quotes/${randomUUID()}/social-cards/${randomUUID()}/download`)
  const response = await download().expect(200)
  assert.equal(response.headers['content-type'], 'image/webp')
  assert.equal(response.headers['content-disposition'], 'attachment; filename="story-signature-design.webp"')
  assert.equal(response.headers['cache-control'], 'private, no-store, max-age=0')
  assert.equal(response.headers['x-content-type-options'], 'nosniff')
  assert.equal(response.headers['access-control-expose-headers'], 'Content-Disposition, Content-Length')
  assert.deepEqual(response.body, file)
  assert(!JSON.stringify(response.headers).includes('private/r2/key'))

  mode = 'unavailable'
  await download().expect(404)
  mode = 'missing'
  await download().expect(404)
  mode = 'not-configured'
  await download().expect(503)
  mode = 'storage-down'
  await download().expect(502)
})

test('only ready non-feed assets owned by a published quote can be selected', async (t) => {
  const pool = getPool()
  const quoteIds = []
  const imageIds = []
  const assetIds = []
  try {
    const insertQuote = async (slug, status) => {
      const result = await pool.query(`INSERT INTO quotes(slug,status,source_url,checked_by,published_at)
        VALUES($1,$2,CASE WHEN $2='published' THEN 'https://example.invalid/source' ELSE NULL END,
          CASE WHEN $2='published' THEN $1 ELSE NULL END,CASE WHEN $2='published' THEN now() ELSE NULL END) RETURNING id`, [slug, status])
      const id = String(result.rows[0].id)
      quoteIds.push(id)
      return id
    }
    const published = await insertQuote(`${marker}-published`, 'published')
    const otherPublished = await insertQuote(`${marker}-other`, 'published')
    const draft = await insertQuote(`${marker}-draft`, 'draft')
    const image = async (suffix, mimeType = 'image/webp') => {
      const result = await pool.query(`INSERT INTO images(r2_key,mime_type,width,height,alt_text)
        VALUES($1,$2,1080,1350,'test') RETURNING id`, [`news/test/${marker}-${suffix}.webp`, mimeType])
      const id = String(result.rows[0].id)
      imageIds.push(id)
      return id
    }
    const card = async (quoteId, imageId, templateId, status = 'ready') => {
      const result = await pool.query(`INSERT INTO quote_social_cards(quote_id,image_id,template_id,status,source_fingerprint)
        VALUES($1::uuid,$2::uuid,$3,$4,$5) RETURNING id`, [quoteId, imageId, templateId, status, `${marker}-${randomUUID()}`])
      const id = String(result.rows[0].id)
      assetIds.push(id)
      return id
    }
    const readyId = await card(published, await image('ready'), 'signature-design')
    const queuedId = await card(published, await image('queued'), 'editorial-photograph', 'queued')
    const feedId = await card(published, await image('feed'), 'feed-thumbnail')
    const draftId = await card(draft, await image('draft'), 'layered-portrait')

    t.after(async () => {
      await pool.query('DELETE FROM quotes WHERE id=ANY($1::uuid[])', [quoteIds])
      await pool.query('DELETE FROM images WHERE id=ANY($1::uuid[])', [imageIds])
      await closePool()
    })

    const ready = await getPublishedReadySocialCardDownload(published, readyId)
    assert.equal(ready.templateId, 'signature-design')
    assert.equal(ready.mimeType, 'image/webp')
    assert.equal(ready.key, `news/test/${marker}-ready.webp`)
    assert.equal(await getPublishedReadySocialCardDownload(published, queuedId), null)
    assert.equal(await getPublishedReadySocialCardDownload(published, feedId), null)
    assert.equal(await getPublishedReadySocialCardDownload(draft, draftId), null)
    assert.equal(await getPublishedReadySocialCardDownload(otherPublished, readyId), null)
    assert.equal(await getPublishedReadySocialCardDownload(published, randomUUID()), null)
  } catch (error) {
    await pool.query('DELETE FROM quotes WHERE id=ANY($1::uuid[])', [quoteIds])
    await pool.query('DELETE FROM images WHERE id=ANY($1::uuid[])', [imageIds])
    await closePool()
    throw error
  }
})
