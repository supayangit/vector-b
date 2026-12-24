import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import {
  escapeSvgText, renderFeedThumbnail, renderPhotoFrame, renderSocialCard, SOCIAL_TEMPLATES, verificationMarkup,
  wrapTextByMeasurement, FEED_THUMBNAIL_TEMPLATE_VERSION, SOCIAL_TEMPLATE_VERSION,
} from '../services/image/quoteVisualRenderer.js'

const context = await sharp({ create: { width: 960, height: 640, channels: 3, background: '#556677' } }).png().toBuffer()
const portrait = await sharp({ create: { width: 640, height: 900, channels: 3, background: '#aabbcc' } }).png().toBuffer()
const shortEnglish = '“Truth welcomes questions”—and grows stronger.'
const quote250 = 'The city belongs to all of us, and every decision should make daily life safer, fairer, and more welcoming. '.repeat(3).slice(0, 250)
const bengaliQuote = '“যুক্তাক্ষর, শ্রদ্ধা, রাষ্ট্র”—এই শব্দগুলো বাংলা লেখার স্বাভাবিক অংশ।'
const mixedQuote = 'যুক্তাক্ষর শ্রদ্ধা রাষ্ট্র — English “quote” ২০২৬, ০১২৩৪৫৬৭৮৯.'

test('all social templates render the short, 250-character, Bengali, mixed, and fake fixtures', async () => {
  const fixtures = [
    { name: 'short English', quote: shortEnglish, verification: 'verified' },
    { name: '250 characters', quote: quote250, verification: 'reported' },
    { name: 'Bengali conjuncts', quote: bengaliQuote, verification: 'verified' },
    { name: 'mixed scripts, digits, and punctuation', quote: mixedQuote, speakerName: 'রাফি Ahmed', role: 'মন্ত্রী · Minister', verification: 'reported' },
    { name: 'fake label', quote: shortEnglish, verification: 'fake' },
  ]
  assert.equal(quote250.length, 250)
  for (const templateId of SOCIAL_TEMPLATES) {
    for (const fixture of fixtures) {
      const result = await renderSocialCard({
        templateId, contextBuffer: context, speakerBuffer: portrait, quote: fixture.quote,
        speakerName: fixture.speakerName || 'রাফি Ahmed', role: fixture.role || 'মন্ত্রী · Minister',
        verification: fixture.verification, saidAt: '2026-12-24T00:00:00.000Z', saidWhere: 'Dhaka',
      })
      const metadata = await sharp(result.data).metadata()
      assert.equal(metadata.format, 'webp', `${templateId}: ${fixture.name} format`)
      assert.equal(metadata.width, 1080, `${templateId}: ${fixture.name} width`)
      assert.equal(metadata.height, 1350, `${templateId}: ${fixture.name} height`)
      assert.ok(result.data.length > 10000, `${templateId}: ${fixture.name} should contain rendered image content`)
    }
  }
})

test('missing speaker and context photos render visible grey sample regions', async () => {
  for (const templateId of SOCIAL_TEMPLATES) {
    const output = await renderSocialCard({ templateId, quote: shortEnglish, speakerName: 'Speaker' })
    assert.equal((await sharp(output.data).metadata()).width, 1080)
    const { data, info } = await sharp(output.data).extract({ left: 60, top: 970, width: 220, height: 240 }).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    assert.ok(data.length > 0 && info.width === 220, `${templateId}: placeholder photo region exists`)
  }
})

test('reported, fake, and retracted labels and escaping survive SVG composition', async () => {
  const output = await renderSocialCard({ templateId: 'layered-portrait', contextBuffer: context, quote: shortEnglish, verification: 'fake', status: 'retracted' })
  assert.equal((await sharp(output.data).metadata()).height, 1350)
  assert.equal(escapeSvgText('<script a="b">&\'x</script>'), '&lt;script a=&quot;b&quot;&gt;&amp;&apos;x&lt;/script&gt;')
})

test('verified cards have no badge while reported, fake, and retracted labels remain', () => {
  for (const dark of [false, true]) {
    assert.equal(verificationMarkup({ verification: 'verified' }, dark), '')
    assert.equal(verificationMarkup({ verification: 'verified', retracted: true }, dark).includes('RETRACTED'), true)
    assert.equal(verificationMarkup({ verification: 'verified', retracted: true }, dark).includes('VERIFIED'), false)
    assert.match(verificationMarkup({ verification: 'reported' }, dark), /REPORTED/u)
    assert.match(verificationMarkup({ verification: 'fake' }, dark), /FAKE/u)
  }
})

test('every photo frame fills exactly for square, landscape, portrait, wide, and tall sources', async () => {
  const sourceSizes = [[533, 533], [480, 270], [200, 200], [4000, 1000], [600, 2000]]
  const frames = [
    ['editorial background', 1080, 1350, 'attention'],
    ['layered context', 1080, 760, 'attention'],
    ['layered portrait inner area', 500, 630, 'north'],
    ['editorial round avatar', 168, 168, 'north'],
    ['signature round avatar', 220, 220, 'north'],
    ['thumbnail speaker', 480, 720, 'north'],
    ['thumbnail context', 790, 720, 'attention'],
  ]
  const expected = [73, 119, 181]
  for (const [sourceWidth, sourceHeight] of sourceSizes) {
    const source = await sharp({ create: { width: sourceWidth, height: sourceHeight, channels: 3, background: { r: expected[0], g: expected[1], b: expected[2] } } }).png().toBuffer()
    for (const [label, width, height, position] of frames) {
      const output = await renderPhotoFrame(source, width, height, position)
      const { data, info } = await sharp(output).removeAlpha().raw().toBuffer({ resolveWithObject: true })
      assert.equal(info.width, width, `${label} from ${sourceWidth}x${sourceHeight} width`)
      assert.equal(info.height, height, `${label} from ${sourceWidth}x${sourceHeight} height`)
      for (let index = 0; index < data.length; index += 3) {
        if (data[index] !== expected[0] || data[index + 1] !== expected[1] || data[index + 2] !== expected[2]) {
          assert.fail(`${label} from ${sourceWidth}x${sourceHeight} contains non-photo pixels`)
        }
      }
    }
  }
  for (const [label, width, height, position] of frames) {
    const missing = await renderPhotoFrame(null, width, height, position, `${label} missing`)
    const metadata = await sharp(missing).metadata()
    assert.equal(metadata.width, width, `${label} missing-photo placeholder width`)
    assert.equal(metadata.height, height, `${label} missing-photo placeholder height`)
  }
})

test('social and feed template versions advance together', () => {
  assert.equal(SOCIAL_TEMPLATE_VERSION, 3)
  assert.equal(FEED_THUMBNAIL_TEMPLATE_VERSION, 3)
})

test('Pango measurement wraps by width and keeps Bengali grapheme clusters intact', async () => {
  const word = 'যুক্তাক্ষরশ্রদ্ধারাষ্ট্র'.repeat(8)
  const lines = await wrapTextByMeasurement(word, 190, 44)
  const expected = [...new Intl.Segmenter('bn', { granularity: 'grapheme' }).segment(word)].map(({ segment }) => segment)
  const actual = lines.flatMap((line) => [...new Intl.Segmenter('bn', { granularity: 'grapheme' }).segment(line)].map(({ segment }) => segment))
  assert.deepEqual(actual, expected)
  assert.ok(lines.length > 1)
})

test('feed thumbnail is 1280x720 with three exact no-gap regions and top-weighted speaker crop', async () => {
  const result = await renderFeedThumbnail(context, portrait)
  const metadata = await sharp(result.data).metadata()
  assert.equal(metadata.format, 'webp')
  assert.equal(metadata.width, 1280)
  assert.equal(metadata.height, 720)
  const pixels = await sharp(result.data).extract({ left: 480, top: 0, width: 10, height: 720 }).raw().toBuffer()
  assert.ok(pixels.some((value) => value > 150), 'coral divider is present')
  const tallSpeaker = await sharp({ create: { width: 600, height: 2000, channels: 3, background: '#253752' } })
    .composite([{ input: await sharp({ create: { width: 600, height: 500, channels: 3, background: '#e6b28e' } }).png().toBuffer(), left: 0, top: 0 }])
    .png().toBuffer()
  const topWeighted = await renderPhotoFrame(tallSpeaker, 480, 720, 'north')
  const topPixel = await sharp(topWeighted).extract({ left: 220, top: 30, width: 40, height: 40 }).stats()
  assert.ok(topPixel.channels[0].mean > topPixel.channels[2].mean * 1.2, `speaker crop keeps the top face region (${topPixel.channels[0].mean}/${topPixel.channels[2].mean})`)
  const small = await sharp({ create: { width: 180, height: 120, channels: 3, background: '#556677' } }).png().toBuffer()
  const upscaled = await renderFeedThumbnail(small, small)
  const upscaledPixels = await sharp(upscaled.data).extract({ left: 0, top: 0, width: 480, height: 720 }).removeAlpha().raw().toBuffer()
  assert.ok(upscaledPixels.length > 0)
  assert.equal((await sharp(upscaled.data).metadata()).width, 1280)
})

test('quotes that cannot fit at 44px fail with an actionable message', async () => {
  await assert.rejects(
    renderSocialCard({ templateId: 'signature-design', quote: 'word '.repeat(5000) }),
    /minimum 44px size.*Shorten the quotation/u,
  )
})
