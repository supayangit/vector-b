import test from 'node:test'
import assert from 'node:assert/strict'
import { rankNewsCategories } from '../services/recommendation/newsCategoryRailService.js'

const category = (slug, usageCount = 0) => ({ _id: slug, slug, name: slug, usageCount, isActive: true })
const publishedAt = (ageDays) => new Date(Date.now() - ageDays * 86400000)

test('signed and guest news affinities rank preferred categories before cold-start activity', () => {
  const categories = [category('sports', 100), category('world'), category('technology')]
  const candidates = [
    { categorySlug: 'world', recentReadCount: 10, publishedAt: publishedAt(1) },
    { categorySlug: 'technology', recentShareCount: 5, publishedAt: publishedAt(0) },
  ]
  const affinity = { categories: new Map([['technology', 4]]), tags: new Map(), hasSignal: true }
  const ranked = rankNewsCategories(categories, candidates, affinity)
  assert.equal(ranked[0].slug, 'technology')
})

test('cold-start ordering uses article activity and stable usage/slug tie breaks', () => {
  const categories = [category('zeta', 10), category('alpha', 10), category('quiet', 50)]
  const candidates = [
    { categorySlug: 'alpha', recentReadCount: 12, recentShareCount: 2, publishedAt: publishedAt(1) },
    { categorySlug: 'zeta', recentReadCount: 12, recentShareCount: 2, publishedAt: publishedAt(1) },
  ]
  const emptyAffinity = { categories: new Map(), tags: new Map(), hasSignal: false }
  const first = rankNewsCategories(categories, candidates, emptyAffinity)
  const second = rankNewsCategories([...categories].reverse(), candidates, emptyAffinity)
  assert.deepEqual(first.map((item) => item.slug), second.map((item) => item.slug))
  assert.equal(first[0].slug, 'alpha')
  assert.equal(first[2].slug, 'quiet')
})

test('tag affinity contributes to the category that publishes matching articles', () => {
  const categories = [category('policy'), category('culture')]
  const candidates = [
    { categorySlug: 'policy', tagSlugs: ['elections'], publishedAt: publishedAt(4) },
    { categorySlug: 'culture', tagSlugs: ['arts'], publishedAt: publishedAt(0) },
  ]
  const affinity = { categories: new Map(), tags: new Map([['elections', 3]]), hasSignal: true }
  assert.equal(rankNewsCategories(categories, candidates, affinity)[0].slug, 'policy')
})
