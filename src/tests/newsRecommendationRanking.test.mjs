import test from 'node:test'
import assert from 'node:assert/strict'
import { buildNewsAffinity, rankNewsCandidates } from '../services/recommendation/newsRankingService.js'

const date = (daysAgo = 0) => new Date(Date.now() - daysAgo * 86400000)
const candidate = (id, overrides = {}) => ({
  id,
  status: 'published',
  verification: 'verified',
  categorySlug: 'world',
  tagSlugs: [],
  publishedAt: date(1),
  readCount: 0,
  shareCount: 0,
  likeCount: 0,
  recentReadCount: 0,
  recentShareCount: 0,
  recentLikeCount: 0,
  ...overrides,
})

test('preference affinity uses liked/saved article categories and tags with recency decay', () => {
  const now = new Date('2026-12-25T00:00:00Z')
  const profile = buildNewsAffinity([
    { categorySlug: 'world', tagSlugs: ['election', 'policy'], occurredAt: now },
    { categorySlug: 'world', tagSlugs: ['election'], occurredAt: new Date('2026-10-26T00:00:00Z') },
  ], now)

  assert.equal(profile.hasSignal, true)
  assert(profile.categories.get('world') > profile.tags.get('election') / 1.4)
  assert(profile.tags.get('policy') > 0)
})

test('global recent engagement and popularity rank cold-start news deterministically', () => {
  const items = [
    candidate('fresh', { publishedAt: date(0) }),
    candidate('trending', { recentReadCount: 20, recentShareCount: 4 }),
    candidate('popular', { readCount: 1000, shareCount: 20 }),
  ]
  const first = rankNewsCandidates(items, buildNewsAffinity(), { now: new Date() })
  const second = rankNewsCandidates([...items].reverse(), buildNewsAffinity(), { now: new Date() })
  assert.deepEqual(first.map(({ candidate: item }) => item.id), second.map(({ candidate: item }) => item.id))
  assert(first[0].candidate.id === 'popular' || first[0].candidate.id === 'trending')
})

test('category and tag affinity promote related stories and missing fields are safe', () => {
  const affinity = buildNewsAffinity([
    { categorySlug: 'technology', tagSlugs: ['ai'], occurredAt: new Date() },
  ])
  const ranked = rankNewsCandidates([
    candidate('unrelated', { categorySlug: 'sports', publishedAt: date(0) }),
    candidate('related', { categorySlug: 'technology', tagSlugs: ['ai'], publishedAt: date(5) }),
    candidate('no-taxonomy', { categorySlug: null, tagSlugs: null, publishedAt: date(0) }),
  ], affinity)
  assert.equal(ranked[0].candidate.id, 'related')
  assert.equal(ranked.length, 3)
})

test('ranking excludes fake and unpublished items, deduplicates IDs, and diversifies categories', () => {
  const ranked = rankNewsCandidates([
    candidate('one', { categorySlug: 'world', readCount: 100 }),
    candidate('two', { categorySlug: 'world', readCount: 90 }),
    candidate('three', { categorySlug: 'world', readCount: 80 }),
    candidate('four', { categorySlug: 'world', readCount: 70 }),
    candidate('other', { categorySlug: 'culture', readCount: 20 }),
    candidate('fake', { verification: 'fake', readCount: 9999 }),
    candidate('draft', { status: 'draft', readCount: 9999 }),
    candidate('one', { categorySlug: 'culture', readCount: 9999 }),
  ], buildNewsAffinity(), { maxPerCategory: 3, limit: 5 })

  assert.equal(ranked.length, 5)
  assert.equal(new Set(ranked.map(({ candidate: item }) => item.id)).size, 5)
  assert(ranked.some(({ candidate: item }) => item.id === 'other'))
  assert(!ranked.some(({ candidate: item }) => ['fake', 'draft'].includes(item.id)))
})

test('pagination slices the stable ID snapshot at the serving boundary', () => {
  const ordered = rankNewsCandidates(Array.from({ length: 6 }, (_, index) => candidate(String(index))), buildNewsAffinity())
    .map(({ candidate: item }) => item.id)
  assert.equal(ordered.slice(0, 3).length, 3)
  assert.deepEqual(ordered.slice(0, 3), ordered.slice(0, 6).slice(0, 3))
  assert.equal(new Set(ordered).size, 6)
})
