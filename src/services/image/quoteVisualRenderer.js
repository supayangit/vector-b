import sharp from 'sharp'
import { FEED_THUMBNAIL_TEMPLATE_VERSION, SOCIAL_TEMPLATE_VERSION } from './visualAssetVersions.js'

export { FEED_THUMBNAIL_TEMPLATE_VERSION, SOCIAL_TEMPLATE_VERSION }
export const SOCIAL_TEMPLATES = ['editorial-photograph', 'signature-design', 'layered-portrait']

const CARD_WIDTH = 1080
const CARD_HEIGHT = 1350
const NAVY = '#1b2133'
const CORAL = '#c9403b'
const CORAL_ON_DARK = '#f0716c'
const CREAM = '#fdf3ec'
const SERIF = 'Noto Serif, Noto Serif Bengali'
const SANS = 'Noto Sans, Noto Sans Bengali'
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

const escapeXml = (value = '') => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char])
export const escapeSvgText = escapeXml

const textRasterWidth = async (text, family, size, weight = 400) => {
  const content = weight === 400 ? escapeXml(text || ' ') : `<span weight="${weight}">${escapeXml(text || ' ')}</span>`
  const raster = await sharp({ text: { text: content, font: `${family} ${size}`, dpi: 72, wrap: 'none', rgba: true } }).png().toBuffer()
  const metadata = await sharp(raster).metadata()
  return metadata.width || 0
}

export async function wrapTextByMeasurement(value, maxWidth, size, family = 'Noto Serif', weight = 400) {
  const words = String(value || '').trim().split(/\s+/u).filter(Boolean)
  const lines = []
  let line = ''
  const measured = new Map()
  const widthOf = async (text) => {
    const key = `${family}\u0000${weight}\u0000${size}\u0000${text}`
    if (!measured.has(key)) measured.set(key, await textRasterWidth(text, family, size, weight))
    return measured.get(key)
  }
  const addLongWord = async (word) => {
    let fragment = ''
    for (const { segment } of segmenter.segment(word)) {
      const next = fragment + segment
      if (fragment && await widthOf(next) > maxWidth) {
        lines.push(fragment)
        fragment = segment
      } else {
        fragment = next
      }
      if (await widthOf(fragment) > maxWidth) throw new Error('A single grapheme is wider than the social-card text area.')
    }
    return fragment
  }
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word
    if (await widthOf(candidate) <= maxWidth) {
      line = candidate
      continue
    }
    if (line) lines.push(line)
    line = ''
    if (await widthOf(word) <= maxWidth) {
      line = word
      continue
    }
    line = await addLongWord(word)
  }
  if (line) lines.push(line)
  return lines.length ? lines : ['']
}

const fitQuote = async (quote, { width, height, maxSize, minSize = 44, weight = 400 }) => {
  for (let size = maxSize; size >= minSize; size -= 4) {
    const lines = await wrapTextByMeasurement(quote, width, size, 'Noto Serif', weight)
    const lineHeight = Math.ceil(size * 1.18)
    if (lines.length * lineHeight <= height) return { lines, size, lineHeight, height: lines.length * lineHeight }
  }
  throw new Error(`Quotation cannot fit this social card at the minimum 44px size. Shorten the quotation before generating the card.`)
}

const svgBuffer = (body, width = CARD_WIDTH, height = CARD_HEIGHT) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`)
const svgText = (text, x, y, size, fill, family = SANS, weight = 400, extra = '') => `<text x="${x}" y="${y}" font-family="${family}" font-size="${size}" font-weight="${weight}" fill="${fill}" ${extra}>${escapeXml(text)}</text>`
const svgMultiline = (lines, x, top, size, lineHeight, fill, family = SERIF, weight = 400, anchor = 'start') => lines.map((line, index) => svgText(line, x, top + size + index * lineHeight, size, fill, family, weight, anchor === 'start' ? '' : `text-anchor="${anchor}"`)).join('')

const placeholder = (width, height, label) => {
  const cx = Math.round(width / 2)
  const cy = Math.round(height / 2)
  const radius = Math.max(20, Math.min(width, height) * 0.095)
  const headY = cy - Math.round(radius * 0.9)
  const bodyY = cy + Math.round(radius * 0.1)
  const labelSize = Math.max(26, Math.min(32, Math.floor(width / Math.max(11, label.length * 0.62))))
  return svgBuffer(`<rect width="${width}" height="${height}" fill="#788198"/><circle cx="${cx}" cy="${headY}" r="${radius}" fill="#aeb5c4"/><path d="M${cx - radius * 2.1} ${bodyY + radius * 2.4}c0-${radius * 2.25} ${radius * 1.1}-${radius * 3.1} ${radius * 2.1}-${radius * 3.1}s${radius * 2.1} ${radius * 0.85} ${radius * 2.1} ${radius * 3.1}v${radius * 0.6}h-${radius * 4.2}z" fill="#aeb5c4"/>${svgText(label, cx, height - 34, labelSize, '#ffffff', SANS, 600, 'text-anchor="middle"')}`, width, height)
}

export const renderPhotoFrame = async (input, width, height, position = 'attention', label = 'Photo unavailable') => {
  if (!input) return placeholder(width, height, label)
  return sharp(input, { limitInputPixels: 40000000 })
    .rotate()
    .resize(width, height, { fit: 'cover', position, withoutEnlargement: false })
    .png().toBuffer()
}

export const verificationMarkup = ({ verification, retracted }, dark) => {
  const label = String(verification || 'reported').toLowerCase()
  if (label === 'verified' && !retracted) return ''
  const isFake = label === 'fake'
  const primaryText = isFake ? '#ffffff' : NAVY
  const primaryFill = isFake ? CORAL : (dark ? CREAM : 'none')
  const primaryStroke = isFake ? CORAL : (dark ? CREAM : NAVY)
  const statusWidth = Math.max(180, label.length * 19 + 56)
  const x = CARD_WIDTH - statusWidth - 56
  const first = label === 'verified' ? '' : `<rect x="${x}" y="52" width="${statusWidth}" height="62" rx="31" fill="${primaryFill}" stroke="${primaryStroke}" stroke-width="3"/>${svgText(label.toUpperCase(), x + statusWidth / 2, 93, 28, primaryText, SANS, 700, 'text-anchor="middle"')}`
  if (!retracted) return first
  const retractedX = label === 'verified' ? CARD_WIDTH - 276 : x - 240
  return `${first}<rect x="${retractedX}" y="52" width="220" height="62" rx="31" fill="${CORAL}"/><text x="${retractedX + 110}" y="93" font-family="${SANS}" font-size="28" font-weight="700" fill="#ffffff" text-anchor="middle">RETRACTED</text>`
}

const wordmark = (x, y, color, inBox = false) => {
  const text = `<text x="${x}" y="${y}" font-family="${SERIF}" font-size="46" font-weight="700" fill="${color}"><tspan fill="${CORAL_ON_DARK}">V</tspan>ectorNow<tspan fill="${CORAL_ON_DARK}">.</tspan></text>`
  return inBox ? `<rect x="${x - 20}" y="${y - 58}" width="330" height="84" fill="${NAVY}"/>${text}` : text
}

const normalizedInfo = (value) => String(value || '').trim()
const datePlaceText = ({ saidAt, saidWhere }) => {
  const parts = []
  if (saidAt) {
    const date = new Date(saidAt)
    parts.push(Number.isNaN(date.getTime()) ? String(saidAt) : new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(date))
  }
  if (normalizedInfo(saidWhere)) parts.push(String(saidWhere).trim())
  return parts.join(' · ')
}

const circularPhotoLayers = async (speakerBuffer, diameter, left, top, ringColor, ringWidth = 8) => {
  const photo = await renderPhotoFrame(speakerBuffer, diameter, diameter, 'north')
  const mask = svgBuffer(`<circle cx="${diameter / 2}" cy="${diameter / 2}" r="${diameter / 2 - ringWidth}" fill="#fff"/><circle cx="${diameter / 2}" cy="${diameter / 2}" r="${diameter / 2 - ringWidth / 2}" fill="none" stroke="${ringColor}" stroke-width="${ringWidth}"/>`, diameter, diameter)
  const clipped = await sharp(photo).composite([{ input: mask, blend: 'dest-in' }, { input: svgBuffer(`<circle cx="${diameter / 2}" cy="${diameter / 2}" r="${diameter / 2 - ringWidth / 2}" fill="none" stroke="${ringColor}" stroke-width="${ringWidth}"/>`, diameter, diameter) }]).png().toBuffer()
  return { input: clipped, left, top }
}

const cardSvg = async ({ templateId, quote, speakerName, role, verification, retracted, saidAt, saidWhere }) => {
  const details = datePlaceText({ saidAt, saidWhere })
  const cleanRole = normalizedInfo(role)
  const cleanName = normalizedInfo(speakerName) || 'Speaker'
  let body = ''
  let quoteLayout
  if (templateId === 'editorial-photograph') {
    quoteLayout = await fitQuote(quote, { width: 936, height: 450, maxSize: 68 })
    body = `<defs><linearGradient id="bottomShade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${NAVY}" stop-opacity="0"/><stop offset=".2" stop-color="${NAVY}" stop-opacity=".55"/><stop offset="1" stop-color="${NAVY}" stop-opacity=".98"/></linearGradient></defs><rect y="350" width="1080" height="1000" fill="url(#bottomShade)"/>${wordmark(76, 108, '#ffffff', true)}${verificationMarkup({ verification, retracted }, true)}<text x="68" y="526" font-family="${SERIF}" font-size="102" font-weight="700" fill="${CORAL_ON_DARK}">“</text>${svgMultiline(quoteLayout.lines, 72, 538, quoteLayout.size, quoteLayout.lineHeight, '#ffffff', SERIF, 400)}`
    const speakerY = 538 + quoteLayout.height + 24
    if (speakerY + 168 > 1160) throw new Error('Quotation cannot fit this social card at the minimum 44px size. Shorten the quotation before generating the card.')
    body += `${svgText(cleanName, 264, speakerY + 62, 46, '#ffffff', SANS, 700)}${svgText(cleanRole || 'Role not provided', 264, speakerY + 112, 32, '#e3e6ed', SANS, 400)}<path d="M64 1194H1016" stroke="#e3e6ed" stroke-opacity=".5" stroke-width="2"/>${details ? svgText(details, 64, 1262, 28, '#ffffff', SANS, 400) : ''}${svgText('vectornow.site', 1016, 1262, 28, '#ffffff', SANS, 700, 'text-anchor="end"')}`
  } else if (templateId === 'signature-design') {
    quoteLayout = await fitQuote(quote, { width: 936, height: 450, maxSize: 82, weight: 700 })
    const groupTop = 188 + (720 - (194 + 48 + quoteLayout.height)) / 2
    const quoteTop = groupTop + 159
    body = `<rect width="1080" height="1350" fill="${CREAM}"/><rect width="1080" height="18" fill="${CORAL}"/>${wordmark(72, 122, NAVY)}${verificationMarkup({ verification, retracted }, false)}<text x="540" y="${groupTop + 230}" font-family="${SERIF}" font-size="260" font-weight="700" fill="${CORAL}" text-anchor="middle">“</text>${svgMultiline(quoteLayout.lines, 540, quoteTop, quoteLayout.size, quoteLayout.lineHeight, NAVY, SERIF, 700, 'middle')}<rect y="950" width="1080" height="400" fill="${NAVY}"/>${svgText(cleanName, 340, 1060, 52, '#ffffff', SANS, 700)}${svgText(cleanRole || 'Role not provided', 340, 1118, 34, '#d9deea', SANS, 400)}${details ? svgText(details, 72, 1288, 28, '#d9deea', SANS, 400) : ''}${svgText('vectornow.site', 1008, 1288, 28, '#ffffff', SANS, 700, 'text-anchor="end"')}`
  } else {
    const quoteWithMarks = `“${String(quote || '').trim().replace(/^[\u201c\u2018"']|[\u201d\u2019"']$/gu, '').trim()}”`
    quoteLayout = await fitQuote(quoteWithMarks, { width: 968, height: 374, maxSize: 60 })
    const quoteAreaTop = 796
    const quoteAreaHeight = 374
    const quoteTop = quoteAreaTop + (quoteAreaHeight - quoteLayout.height) / 2
    body = `<rect y="760" width="1080" height="590" fill="${NAVY}"/><rect y="760" width="1080" height="12" fill="${CORAL_ON_DARK}"/>${wordmark(76, 108, '#ffffff', true)}${verificationMarkup({ verification, retracted }, true)}${svgMultiline(quoteLayout.lines, 56, quoteTop, quoteLayout.size, quoteLayout.lineHeight, '#ffffff', SERIF, 400)}${svgText(cleanName, 56, 1210, 44, CORAL_ON_DARK, SANS, 300)}${svgText(cleanRole || 'Role not provided', 56, 1256, 30, '#d9deea', SANS, 400)}${details ? svgText(details, 56, 1320, 28, '#d9deea', SANS, 400) : ''}${svgText('vectornow.site', 1024, 1320, 30, '#ffffff', SANS, 700, 'text-anchor="end"')}`
  }
  return { svg: svgBuffer(body), quoteLayout }
}

export async function renderSocialCard({ templateId, contextBuffer, speakerBuffer, quote, speakerName, role, verification = 'reported', status = 'draft', saidAt = null, saidWhere = null }) {
  if (!SOCIAL_TEMPLATES.includes(templateId)) throw new Error(`Unsupported social-card template: ${templateId}`)
  if (!String(quote || '').trim()) throw new Error('A saved quotation is required to generate a social card')
  const { svg } = await cardSvg({ templateId, quote: String(quote), speakerName, role, verification, retracted: status === 'retracted', saidAt, saidWhere })
  const composites = [{ input: svg }]
  if (templateId === 'editorial-photograph') {
    composites.push(await circularPhotoLayers(speakerBuffer, 168, 64, 986, CORAL_ON_DARK, 8))
  } else if (templateId === 'signature-design') {
    composites.push(await circularPhotoLayers(speakerBuffer, 220, 72, 984, CORAL_ON_DARK, 8))
  } else {
    const context = await renderPhotoFrame(contextBuffer, CARD_WIDTH, 760, 'attention')
    const portrait = await renderPhotoFrame(speakerBuffer, 500, 630, 'north')
    const portraitFrame = svgBuffer('<rect width="520" height="650" fill="#ffffff"/>', 520, 650)
    composites.unshift({ input: context, left: 0, top: 0 })
    composites.push({ input: portraitFrame, left: 484, top: 140 }, { input: portrait, left: 494, top: 150 })
  }
  if (templateId === 'editorial-photograph') composites.unshift({ input: await renderPhotoFrame(contextBuffer, CARD_WIDTH, CARD_HEIGHT, 'attention') })
  const background = sharp({ create: { width: CARD_WIDTH, height: CARD_HEIGHT, channels: 3, background: CREAM } })
  const data = await background.composite(composites).webp({ quality: 88, effort: 4 }).toBuffer()
  return { data, width: CARD_WIDTH, height: CARD_HEIGHT, mimeType: 'image/webp' }
}

export async function renderFeedThumbnail(contextBuffer, speakerBuffer) {
  const width = 1280
  const height = 720
  const speakerWidth = 480
  const dividerWidth = 10
  const contextWidth = width - speakerWidth - dividerWidth
  const speaker = await renderPhotoFrame(speakerBuffer, speakerWidth, height, 'north')
  const context = await renderPhotoFrame(contextBuffer, contextWidth, height, 'attention')
  const divider = svgBuffer(`<rect width="${dividerWidth}" height="${height}" fill="${CORAL}"/>`, dividerWidth, height)
  const data = await sharp({ create: { width, height, channels: 3, background: '#788198' } })
    .composite([{ input: speaker, left: 0, top: 0 }, { input: divider, left: speakerWidth, top: 0 }, { input: context, left: speakerWidth + dividerWidth, top: 0 }])
    .webp({ quality: 86, effort: 4 }).toBuffer()
  return { data, width, height, mimeType: 'image/webp' }
}
