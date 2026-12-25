import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildRelatedQuoteIdsQuery,
  orderRelatedQuotesByRankedIds,
  RELATED_QUOTE_IDS_SQL,
} from '../repositories/relatedQuoteRepository.js'

test('related query caps results at 16 and requests the requested smaller limit', () => {
  assert.equal(buildRelatedQuoteIdsQuery('post-id').limit, 16)
  assert.equal(buildRelatedQuoteIdsQuery('post-id', 50).values[1], 16)
  assert.equal(buildRelatedQuoteIdsQuery('post-id', 7).values[1], 7)
  assert.match(RELATED_QUOTE_IDS_SQL, /LIMIT \$2::int/)
})

test('related query ranks the requested relationship levels before stable score/date/id ordering', () => {
  const first = RELATED_QUOTE_IDS_SQL.indexOf('WHEN same_category AND shared_tag_count >= 2 THEN 1')
  const second = RELATED_QUOTE_IDS_SQL.indexOf('WHEN same_category OR shared_tag_count >= 2 THEN 2')
  const third = RELATED_QUOTE_IDS_SQL.indexOf('WHEN same_speaker OR shared_tag_count = 1 THEN 3')
  const fourth = RELATED_QUOTE_IDS_SQL.indexOf('WHEN shared_topic_term_count >= 2 THEN 4')
  const fallback = RELATED_QUOTE_IDS_SQL.indexOf('ELSE 5')
  assert(first >= 0 && first < second && second < third && third < fourth && fourth < fallback)
  assert.match(RELATED_QUOTE_IDS_SQL, /ORDER BY priority ASC, score DESC, published_at DESC NULLS LAST, id DESC/)
  assert.match(RELATED_QUOTE_IDS_SQL, /\[\[:space:\]\[:punct:\]।\]\+/)
})

test('related query excludes the current post, unpublished, fake, and retracted content', () => {
  assert.match(RELATED_QUOTE_IDS_SQL, /candidate\.id <> current_post\.id/)
  assert.match(RELATED_QUOTE_IDS_SQL, /candidate\.status = 'published'/)
  assert.match(RELATED_QUOTE_IDS_SQL, /NOT IN \('fake', 'retracted'\)/)
  assert.match(RELATED_QUOTE_IDS_SQL, /lower\(btrim\(candidate\.verification\)\), ''\) <> 'fake'/)
})

test('ranked hydration removes duplicate IDs, preserves SQL order, and returns fewer than 16 when fewer exist', () => {
  const rankedIds = ['post-b', 'post-a', 'post-b', 'post-c', 'unhydrated']
  const hydrated = [
    { id: 'post-a', headline: 'A' },
    { id: 'post-b', headline: 'B' },
    { id: 'post-c', headline: 'C' },
  ]
  const result = orderRelatedQuotesByRankedIds(rankedIds, hydrated, 16)
  assert.deepEqual(result.map((post) => post.id), ['post-b', 'post-a', 'post-c'])
  assert.equal(orderRelatedQuotesByRankedIds(rankedIds, hydrated, 2).length, 2)
})
