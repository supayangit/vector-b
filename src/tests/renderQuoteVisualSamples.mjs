import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { renderFeedThumbnail, renderSocialCard } from '../services/image/quoteVisualRenderer.js'

const outputDirectory = await mkdtemp(path.join(os.tmpdir(), 'vectornow-card-redesign-'))
const makePhoto = async (width, height, colors, person = false) => {
  const [first, second, accent] = colors
  const silhouette = person
    ? `<circle cx="${width * 0.52}" cy="${height * 0.34}" r="${Math.min(width, height) * 0.12}" fill="#d9c8b5"/><path d="M${width * 0.18} ${height} Q${width * 0.2} ${height * 0.58} ${width * 0.5} ${height * 0.58} Q${width * 0.82} ${height * 0.58} ${width * 0.85} ${height}Z" fill="#243149"/>`
    : `<path d="M0 ${height * 0.74} L${width * 0.2} ${height * 0.42} L${width * 0.37} ${height * 0.68} L${width * 0.58} ${height * 0.3} L${width} ${height * 0.78} V${height} H0Z" fill="${accent}"/><circle cx="${width * 0.78}" cy="${height * 0.22}" r="${Math.min(width, height) * 0.11}" fill="#f2cf94"/>`
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="${first}"/><stop offset="1" stop-color="${second}"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/>${silhouette}</svg>`
  return sharp(Buffer.from(svg)).png().toBuffer()
}

const contextBuffer = await makePhoto(1800, 1200, ['#71849e', '#29344c', '#9eabb8'])
const speakerBuffer = await makePhoto(1000, 1400, ['#ad8b76', '#455c78', '#d7b08c'], true)
const quote250 = 'The city belongs to all of us, and every decision should make daily life safer, fairer, and more welcoming. '.repeat(3).slice(0, 250)
const items = [
  ['A_editorial_short_english', { templateId: 'editorial-photograph', quote: '“Truth welcomes questions”—and grows stronger.', speakerName: 'Nadia Rahman', role: 'Urban planner', verification: 'verified', saidAt: '2026-12-24T00:00:00.000Z', saidWhere: 'Dhaka' }],
  ['A_editorial_250_english_fake', { templateId: 'editorial-photograph', quote: quote250, speakerName: 'Nadia Rahman', role: 'Urban planner', verification: 'fake', saidWhere: 'Dhaka' }],
  ['B_signature_bengali', { templateId: 'signature-design', quote: '“যুক্তাক্ষর, শ্রদ্ধা, রাষ্ট্র”—এই শব্দগুলো বাংলা লেখার স্বাভাবিক অংশ।', speakerName: 'রাফি আহমেদ', role: 'নগর পরিকল্পনাবিদ', verification: 'verified', saidAt: '2026-12-24T00:00:00.000Z', saidWhere: 'ঢাকা' }],
  ['B_signature_250_english', { templateId: 'signature-design', quote: quote250, speakerName: 'Nadia Rahman', role: 'Urban planner', verification: 'reported' }],
  ['C_layered_mixed_missing_speaker', { templateId: 'layered-portrait', quote: 'যুক্তাক্ষর শ্রদ্ধা রাষ্ট্র — English “quote” ২০২৬, ০১২৩৪৫৬৭৮৯.', speakerName: 'রাফি Ahmed', role: 'মন্ত্রী · Minister', verification: 'reported', status: 'retracted', saidWhere: 'Dhaka' }],
  ['C_layered_bengali', { templateId: 'layered-portrait', quote: '“যুক্তাক্ষর, শ্রদ্ধা, রাষ্ট্র”—এই শব্দগুলো বাংলা লেখার স্বাভাবিক অংশ।', speakerName: 'রাফি আহমেদ', role: 'নগর পরিকল্পনাবিদ', verification: 'verified' }],
]

for (const [name, input] of items) {
  const result = await renderSocialCard({ ...input, contextBuffer, speakerBuffer: name.includes('missing_speaker') ? null : speakerBuffer })
  await writeFile(path.join(outputDirectory, `${name}.webp`), result.data)
  await writeFile(path.join(outputDirectory, `${name}.png`), await sharp(result.data).png().toBuffer())
}
const feed = await renderFeedThumbnail(contextBuffer, speakerBuffer)
await writeFile(path.join(outputDirectory, 'Feed_thumbnail_1280x720.webp'), feed.data)
await writeFile(path.join(outputDirectory, 'Feed_thumbnail_1280x720.png'), await sharp(feed.data).png().toBuffer())
console.log(outputDirectory)
