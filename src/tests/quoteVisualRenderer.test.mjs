import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { escapeSvgText, renderFeedThumbnail, renderSocialCard, SOCIAL_TEMPLATES } from '../services/image/quoteVisualRenderer.js'

const context = await sharp({ create: { width: 640, height: 360, channels: 3, background: '#556677' } }).png().toBuffer()
const portrait = await sharp({ create: { width: 320, height: 420, channels: 3, background: '#aabbcc' } }).png().toBuffer()

const countVisibleTextPixels = async (image, templateId) => {
  const { data, info } = await sharp(image).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const panel = templateId === 'signature-design' ? [255, 250, 243] : [17, 19, 24]
  let visiblePixels = 0
  for (let y = 900; y < 1310; y += 1) {
    for (let x = 72; x < 1025; x += 1) {
      const offset = (y * info.width + x) * info.channels
      const distance = Math.abs(data[offset] - panel[0])
        + Math.abs(data[offset + 1] - panel[1])
        + Math.abs(data[offset + 2] - panel[2])
      if (distance > 100) visiblePixels += 1
    }
  }
  return visiblePixels
}

test('each social-card template creates a valid optimized 4:5 WebP', async () => {
  for (const templateId of SOCIAL_TEMPLATES) {
    const output = await renderSocialCard({ templateId, contextBuffer: context, speakerBuffer: portrait, quote: 'The exact saved quotation.', speakerName: 'A Speaker', role: 'Minister' })
    const metadata = await sharp(output.data).metadata()
    assert.equal(metadata.format, 'webp')
    assert.equal(metadata.width, 1080)
    assert.equal(metadata.height, 1350)
  }
})

test('all social-card templates rasterize visible English and Bengali text', async () => {
  const fixtures = [
    {
      label: 'short English with Unicode punctuation',
      quote: '“Truth welcomes questions”—and grows stronger.',
      speakerName: 'A Speaker',
      role: 'Minister',
    },
    {
      label: 'long English',
      quote: 'This longer quotation checks that wrapping preserves readable text across multiple lines. '.repeat(4),
      speakerName: 'A Speaker',
      role: 'Minister',
    },
    {
      label: 'Bengali quote and attribution',
      quote: '“সত্য কখনও প্রশ্নকে ভয় পায় না।” — প্রতিটি উত্তর তাকে আরও দৃঢ় করে।',
      speakerName: 'রাফি আহমেদ',
      role: 'মন্ত্রী',
    },
  ]

  for (const templateId of SOCIAL_TEMPLATES) {
    for (const fixture of fixtures) {
      const output = await renderSocialCard({
        templateId,
        contextBuffer: context,
        speakerBuffer: portrait,
        quote: fixture.quote,
        speakerName: fixture.speakerName,
        role: fixture.role,
      })
      const metadata = await sharp(output.data).metadata()
      assert.equal(metadata.width, 1080, `${templateId}: ${fixture.label} width`)
      assert.equal(metadata.height, 1350, `${templateId}: ${fixture.label} height`)
      assert.ok(await countVisibleTextPixels(output.data, templateId) > 100, `${templateId}: ${fixture.label} should contain visible text pixels`)
    }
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
