import { withTransaction } from '../../../config/pg.js'
import { listVideoSlugsMatching } from '../../../repositories/videoRepository.js'
import { adjustCategoryUsageCount } from '../../../repositories/categoryRepository.js'
import { adjustTagUsageCount } from '../../../repositories/tagRepository.js'

export const slugify = (value) => String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

export const findAvailableNumericSlug = async (base, excludeId = null) => {
  base = slugify(base || 'video')
  const docs = await listVideoSlugsMatching(base, excludeId)
  const escaped = base.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')
  const matcher = new RegExp(`^${escaped}(?:-(\\d+))?$`, 'i')
  const taken = new Set()
  for (const doc of docs) {
    const match = String(doc.slug || '').match(matcher)
    if (!match) continue
    taken.add(match[1] ? Number(match[1]) : 0)
  }
  if (!taken.has(0)) return base
  let next = 1
  while (taken.has(next)) next += 1
  return `${base}-${next}`
}

export const generateUniqueVideoSlug = async (title) => findAvailableNumericSlug(slugify(title) || 'video')
export const withVideoMetadataTransaction = (work) => withTransaction(work)

export const normalizeCategoryIds = (values = []) => [...new Set((Array.isArray(values) ? values : [values]).filter(Boolean).map((value) => String(value?._id || value)))]
export const normalizeTagIds = (values = []) => [...new Set((Array.isArray(values) ? values : [values]).filter(Boolean).map((value) => String(value?._id || value)))]
export const adjustCategoryUsage = async (ids, delta, executor) => Promise.all(normalizeCategoryIds(ids).map((id) => adjustCategoryUsageCount(id, delta, executor)))
export const adjustTagUsage = async (ids, delta, executor) => Promise.all(normalizeTagIds(ids).map((id) => adjustTagUsageCount(id, delta, executor)))
export const diffIds = (oldIds = [], newIds = []) => {
  const oldSet = new Set(oldIds.map(String)); const newSet = new Set(newIds.map(String))
  return { added: newIds.filter((id) => !oldSet.has(String(id))), removed: oldIds.filter((id) => !newSet.has(String(id))) }
}
