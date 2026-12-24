import sharp from 'sharp'

export const SOCIAL_TEMPLATE_VERSION = 1
export const SOCIAL_TEMPLATES = ['editorial-photograph', 'signature-design', 'layered-portrait']

const escapeXml = (value = '') => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char])

const wrapText = (value, maxChars) => {
  const words = String(value || '').split(/\s+/)
  const lines = []
  let line = ''
  for (const word of words) {
    if (!word) continue
    if (word.length > maxChars) {
      if (line) lines.push(line)
      line = ''
      for (let offset = 0; offset < word.length; offset += maxChars) lines.push(word.slice(offset, offset + maxChars))
      continue
    }
    const candidate = line ? `${line} ${word}` : word
    if (candidate.length > maxChars) { lines.push(line); line = word } else line = candidate
  }
  if (line) lines.push(line)
  return lines
}

export const escapeSvgText = escapeXml

const makeOverlay = ({ templateId, quote, speakerName, role }) => {
  let fontSize = 32
  let lines
  let lineHeight
  let quoteHeight
  for (const size of [32, 28, 24, 20, 17]) {
    const chars = Math.floor(900 / (size * 0.55))
    const wrapped = wrapText(quote, chars)
    const line = Math.round(size * 1.35)
    const height = Math.max(line, wrapped.length * line)
    if (height <= 800) { fontSize = size; lines = wrapped; lineHeight = line; quoteHeight = height; break }
  }
  if (!lines) throw new Error('Quotation is too long to fit safely on a 4:5 social card; shorten it in the source or use another channel.')
  const cardPanelTop = Math.max(310, 1320 - quoteHeight - 210)
  const panelFill = templateId === 'signature-design' ? '#fffaf3' : '#111318'
  const panelText = templateId === 'signature-design' ? '#17191e' : '#ffffff'
  const quoteSvg = lines.map((line, index) => `<text x="90" y="${cardPanelTop + 120 + index * lineHeight}" font-family="Georgia, 'Times New Roman', 'Noto Serif Bengali', serif" font-size="${fontSize}" fill="${panelText}">${escapeXml(line)}</text>`).join('')
  const nameY = cardPanelTop + 145 + quoteHeight
  const designation = role ? `<text x="90" y="${nameY + 36}" font-family="Arial, 'Noto Sans Bengali', sans-serif" font-size="22" fill="${panelText}" opacity=".78">${escapeXml(role)}</text>` : ''
  const logoColor = templateId === 'signature-design' ? '#da514e' : '#ff716e'
  const logo = `<text x="90" y="94" font-family="Georgia, 'Times New Roman', serif" font-size="44" font-weight="700" fill="#ffffff"><tspan fill="${logoColor}">V</tspan>ectorNow<tspan fill="${logoColor}">.</tspan></text>`
  const backdrop = templateId === 'signature-design'
    ? `<rect width="1080" height="1350" fill="#202638"/><circle cx="980" cy="180" r="340" fill="#36425d"/><path d="M0 1060 Q450 760 1080 1000 V1350 H0Z" fill="#da514e"/>`
    : `<rect width="1080" height="1350" fill="url(#shade)"/>`
  const portraitFrame = templateId === 'layered-portrait' ? '<rect x="838" y="84" width="176" height="216" rx="18" fill="#fff" opacity=".95"/>' : ''
  const svg = `<svg width="1080" height="1350" viewBox="0 0 1080 1350" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="shade" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#10131a" stop-opacity=".25"/><stop offset="1" stop-color="#10131a" stop-opacity=".9"/></linearGradient></defs>${backdrop}${logo}<rect x="56" y="${cardPanelTop}" width="968" height="${quoteHeight + 210}" rx="24" fill="${panelFill}" opacity=".94"/><rect x="56" y="${cardPanelTop}" width="8" height="${quoteHeight + 210}" rx="4" fill="#da514e"/>${portraitFrame}${quoteSvg}<text x="90" y="${nameY}" font-family="Arial, 'Noto Sans Bengali', sans-serif" font-size="27" font-weight="700" fill="${panelText}">${escapeXml(speakerName || 'Speaker')}</text>${designation}</svg>`
  return Buffer.from(svg)
}

export async function renderSocialCard({ templateId, contextBuffer, speakerBuffer, quote, speakerName, role }) {
  if (!SOCIAL_TEMPLATES.includes(templateId)) throw new Error(`Unsupported social-card template: ${templateId}`)
  if (!String(quote || '').trim()) throw new Error('A saved quotation is required to generate a social card')
  if (templateId === 'layered-portrait' && !contextBuffer && !speakerBuffer) throw new Error('Layered Portrait needs a context photo or speaker photo')
  const overlay = makeOverlay({ templateId, quote: String(quote), speakerName, role })
  const background = contextBuffer || speakerBuffer
  const composites = [{ input: overlay }]
  if (templateId === 'layered-portrait' && speakerBuffer && contextBuffer) {
    const portrait = await sharp(speakerBuffer, { limitInputPixels: 40000000 }).resize(214, 284, { fit: 'cover', position: 'attention' }).jpeg({ quality: 82 }).toBuffer()
    composites.push({ input: portrait, left: 846, top: 92 })
  }
  const pipeline = background
    ? sharp(background, { limitInputPixels: 40000000 }).resize(1080, 1350, { fit: 'cover', position: 'attention' }).composite(composites)
    : sharp({ create: { width: 1080, height: 1350, channels: 3, background: '#202638' } }).composite(composites)
  const data = await pipeline.webp({ quality: 86, effort: 4 }).toBuffer()
  return { data, width: 1080, height: 1350, mimeType: 'image/webp' }
}

export async function renderFeedThumbnail(contextBuffer) {
  if (!contextBuffer) throw new Error('A context photo is required to generate the feed thumbnail')
  const metadata = await sharp(contextBuffer, { limitInputPixels: 40000000 }).metadata()
  if (!metadata.width || !metadata.height) throw new Error('Context photo has invalid dimensions')
  const scale = Math.min(1, 1280 / metadata.width, 720 / metadata.height)
  const scaledWidth = Math.max(1, Math.floor(metadata.width * scale))
  const scaledHeight = Math.max(1, Math.floor(metadata.height * scale))
  const width = Math.min(scaledWidth, Math.floor(scaledHeight * 16 / 9))
  const height = Math.min(scaledHeight, Math.floor(scaledWidth * 9 / 16))
  const data = await sharp(contextBuffer, { limitInputPixels: 40000000 })
    .resize(width, height, { fit: 'cover', position: 'attention', withoutEnlargement: true })
    .webp({ quality: 84, effort: 4 }).toBuffer()
  const output = await sharp(data).metadata()
  return { data, width: output.width, height: output.height, mimeType: 'image/webp' }
}
