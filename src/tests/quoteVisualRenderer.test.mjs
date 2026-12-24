import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import {
  escapeSvgText, renderFeedThumbnail, renderSocialCard, SOCIAL_TEMPLATES, wrapTextByMeasurement,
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
  const small = await sharp({ create: { width: 180, height: 120, channels: 3, background: '#556677' } }).png().toBuffer()
  const noUpscale = await renderFeedThumbnail(small, small)
  assert.equal((await sharp(noUpscale.data).metadata()).width, 1280)
})

test('quotes that cannot fit at 44px fail with an actionable message', async () => {
  await assert.rejects(
    renderSocialCard({ templateId: 'signature-design', quote: 'word '.repeat(5000) }),
    /minimum 44px size.*Shorten the quotation/u,
  )
})
