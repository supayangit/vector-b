import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { escapeSvgText, renderFeedThumbnail, renderSocialCard, SOCIAL_TEMPLATES } from '../services/image/quoteVisualRenderer.js'

const context = await sharp({ create: { width: 640, height: 360, channels: 3, background: '#556677' } }).png().toBuffer()
const portrait = await sharp({ create: { width: 320, height: 420, channels: 3, background: '#aabbcc' } }).png().toBuffer()

test('each social-card template creates a valid optimized 4:5 WebP', async () => {
  for (const templateId of SOCIAL_TEMPLATES) {
    const output = await renderSocialCard({ templateId, contextBuffer: context, speakerBuffer: portrait, quote: 'The exact saved quotation.', speakerName: 'A Speaker', role: 'Minister' })
    const metadata = await sharp(output.data).metadata()
    assert.equal(metadata.format, 'webp')
    assert.equal(metadata.width, 1080)
    assert.equal(metadata.height, 1350)
  }
})

test('signature design works without optional photographs and long quotations remain complete', async () => {
  const quote = 'Long quotation, with punctuation and exact wording. '.repeat(40)
  const output = await renderSocialCard({ templateId: 'signature-design', quote, speakerName: 'Speaker' })
  assert.equal((await sharp(output.data).metadata()).width, 1080)
  assert.equal(escapeSvgText('<script a="b">&\'x</script>'), '&lt;script a=&quot;b&quot;&gt;&amp;&apos;x&lt;/script&gt;')
})

test('editorial template handles a missing speaker and context gracefully', async () => {
  const output = await renderSocialCard({ templateId: 'editorial-photograph', quote: 'Saved words remain selectable in the article.', speakerName: 'Speaker' })
  assert.equal((await sharp(output.data).metadata()).height, 1350)
  await assert.rejects(renderFeedThumbnail(null), /context photo is required/)
})

test('feed thumbnail keeps a clean landscape crop without enlarging a small source', async () => {
  const output = await renderFeedThumbnail(context)
  const metadata = await sharp(output.data).metadata()
  assert.equal(metadata.format, 'webp')
  assert.equal(metadata.width, 640)
  assert.equal(metadata.height, 360)
  const widerSource = await sharp({ create: { width: 640, height: 400, channels: 3, background: '#556677' } }).png().toBuffer()
  const cropped = await renderFeedThumbnail(widerSource)
  const croppedMetadata = await sharp(cropped.data).metadata()
  assert.equal(croppedMetadata.width, 640)
  assert.equal(croppedMetadata.height, 360)
})

test('extremely long quotations fail explicitly instead of being silently truncated', async () => {
  await assert.rejects(renderSocialCard({ templateId: 'signature-design', quote: 'word '.repeat(5000) }), /too long to fit safely/)
})
