const URL_PATTERN = /https?:\/\/[^\s]+|www\.[^\s]+/giu
const ABBREVIATIONS = new Set(['dr', 'mr', 'mrs', 'ms', 'prof', 'sr', 'jr', 'vs', 'etc', 'approx', 'dept', 'est'])

const capitalizeFirstOutsideUrl = (line) => {
  const urls = []
  const masked = line.replace(URL_PATTERN, (url) => `\uE000${urls.push(url) - 1}\uE001`)
  const firstLetter = /\p{L}/u.exec(masked)
  if (!firstLetter || firstLetter[0] !== firstLetter[0].toLocaleLowerCase()) {
    return masked.replace(/\uE000(\d+)\uE001/gu, (_token, index) => urls[Number(index)])
  }
  const start = firstLetter.index
  const letter = firstLetter[0].toLocaleUpperCase()
  return `${masked.slice(0, start)}${letter}${masked.slice(start + firstLetter[0].length)}`
    .replace(/\uE000(\d+)\uE001/gu, (_token, index) => urls[Number(index)])
}

const punctuationFor = (text) => {
  const bangla = (text.match(/[\u0980-\u09ff]/gu) || []).length
  const latin = (text.match(/[A-Za-z]/gu) || []).length
  return bangla > latin ? '।' : '.'
}

const shouldAddTerminalPunctuation = (text) => {
  if (!text || /[.!?…:;,।\-–—]$/u.test(text)) return false
  if (/(?:https?:\/\/|www\.)\S+$/iu.test(text)) return false
  if (/\b[A-Z]{2,5}$/u.test(text)) return false
  const finalWord = text.match(/([\p{L}]+)$/u)?.[1]?.toLowerCase()
  return !finalWord || !ABBREVIATIONS.has(finalWord)
}

export const normalizeQuoteText = (value) => {
  if (value == null) return null
  return String(value)
  .replace(/\r\n?/g, '\n')
  .split('\n')
  .map((line) => capitalizeFirstOutsideUrl(line.replace(/[\t ]+/g, ' ').replace(/[\t ]+([,.;:!?…।])/gu, '$1').trim()))
  .join('\n')
  .replace(/\n{3,}/g, '\n\n')
  .split('\n')
  .map((line) => {
    const closing = line.match(/["”’')\]]$/u)?.[0] || ''
    const core = closing ? line.slice(0, -1).trimEnd() : line
    if (!shouldAddTerminalPunctuation(core)) return line
    return `${core}${punctuationFor(core)}${closing}`
  })
  .join('\n')
}
