// Category rail test â€” homepage personalized category rail.
//
// Phase A (no DB): the PURE rankCategoriesForRail â€” affinity-first ordering
//   (recent interests primary), deterministic tie-breaks (usageCount desc â†’
//   slug asc), fallback fill, cap, null-affinity fallback, zero-weight
//   handling and duplicate guarantees â€” all without a database.
// Phase B (skipped when PostgreSQL is unreachable): real Category/Video/
//   WatchHistory documents â†’ getCategoryRail end-to-end:
//   guest â†’ deterministic fallback (BYPASS, not personalized); user with a
//   recent engaged watch on a LOW-usage/high-slug category â†’ that category
//   jumps to FIRST (affinity overrides fallback); user without history â†’
//   fallback; >18 actives â†’ capped at 18; inactive categories excluded;
//   legacy 24-hex IDs normalize to strings in affinity keys.
//
// STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET dummies injected before app
// imports (suite convention). No Redis is required â€” every cache helper is
// failure-tolerant and degrades to MISS (fail-open), which this suite also
// exercises implicitly.
//
// Standalone script like the other src/tests/*.test.mjs: exit 0 = pass.

import fs from 'node:fs'

process.env.STRIPE_SECRET_KEY = 'sk_test_VECTOR_local_dummy'
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_VECTOR_local_test_secret'

const lines = []
const log = (...args) => {
  const line = args.join(' ')
  lines.push(line)
  console.log(line)
}
const assert = (condition, message) => {
  if (!condition) throw new Error('ASSERTION FAILED: ' + message)
  log('  ok â€”', message)
}

const { closePool } = await import('../config/pg.js')
const { closeRecommendationCache } = await import('../services/recommendation/recommendationCache.js')
const { createPgFixtures } = await import('./helpers/pgFixtures.mjs')
const { adjustCategoryUsageCount } = await import('../repositories/categoryRepository.js')
const {
	invalidateGuestCategoryRail,
	setGuestCategoryRail,
} = await import('../services/recommendation/recommendationCache.js')
const { updateAdminCategory } = await import('../services/admin/category.service.js')
const {
  rankCategoriesForRail,
  getCategoryRail,
  MAX_CATEGORY_RAIL_LIMIT,
} = await import('../services/recommendation/categoryRailService.js')

const runPhaseA = async () => {
  log('\n--- Phase A: pure rail ranking (no DB) ---')

  // Plain docs: toCategoryId falls back to `id` when `_id` is absent.
  const cat = (id, slug, usageCount = 0) => ({ id, slug, usageCount })
  const hex = (n) => `a${String(n).padStart(23, '0')}`.slice(0, 24)

  // 1. Affinity-first: a weighted category outranks a high-usage fallback one.
  const affinity = new Map([[hex(1), { weight: 0.75, engagement: 1 }]])
  const ranked = rankCategoriesForRail(
    [cat(hex(2), 'alpha', 9999), cat(hex(1), 'zzz-watched', 1)],
    affinity,
    18
  )
  assert(ranked[0].id === hex(1), 'affinity-weighted category ranks FIRST despite low usageCount/high slug')
  assert(ranked[1].id === hex(2), 'fallback category fills the next slot')
  assert(ranked.length === 2, 'no categories lost or duplicated')

  // 2. Deterministic tie-breaks: equal weight â†’ usageCount desc.
  const tie = new Map([
    [hex(1), { weight: 0.5, engagement: 0.5 }],
    [hex(2), { weight: 0.5, engagement: 0.5 }],
  ])
  const tied = rankCategoriesForRail(
    [cat(hex(1), 'a-slug', 10), cat(hex(2), 'b-slug', 50)],
    tie,
    18
  )
  assert(tied[0].id === hex(2) && tied[1].id === hex(1), 'equal affinity â†’ usageCount DESC tie-break')

  // 3. Equal weight AND usageCount â†’ slug ASC.
  const tied2 = rankCategoriesForRail(
    [cat(hex(2), 'b-slug', 10), cat(hex(1), 'a-slug', 10)],
    tie,
    18
  )
  assert(tied2[0].id === hex(1) && tied2[1].id === hex(2), 'equal affinity+usage â†’ slug ASC tie-break')

  // 4. Fallback ordering (null affinity): usageCount desc â†’ slug asc.
  const fallback = rankCategoriesForRail(
    [cat(hex(3), 'zeta', 5), cat(hex(1), 'alpha', 100), cat(hex(2), 'mid', 50)],
    null,
    18
  )
  assert(
    fallback.map((c) => c.id).join(',') === [hex(1), hex(2), hex(3)].join(','),
    'null affinity â†’ deterministic fallback (usageCount desc, slug asc)'
  )

  // 5. Cap: limit respected, strongest affinity + top fallback survive.
  const many = Array.from({ length: 25 }, (_, i) => cat(hex(i + 10), `cat-${String(i).padStart(2, '0')}`, i))
  const capped = rankCategoriesForRail(many, new Map([[hex(34), { weight: 0.9, engagement: 1 }]]), 18)
  assert(capped.length === MAX_CATEGORY_RAIL_LIMIT, 'cap â†’ at most 18 categories')
  assert(capped[0].id === hex(34), 'affinity category first within the cap')
  assert(new Set(capped.map((c) => c.id)).size === capped.length, 'no duplicate categories in the cap')

  // 6. Zero-weight affinity entries are treated as fallback (weight > 0 gate).
  const zeroWeight = rankCategoriesForRail(
    [cat(hex(1), 'zero', 1), cat(hex(2), 'plain', 99)],
    new Map([[hex(1), { weight: 0, engagement: 0 }]]),
    18
  )
  assert(zeroWeight[0].id === hex(2), 'zero-weight affinity does not outrank fallback')

  // 7. Limit 1 â†’ only the strongest affinity.
  const one = rankCategoriesForRail(
    [cat(hex(2), 'a', 500), cat(hex(1), 'b', 1)],
    new Map([
      [hex(1), { weight: 0.4, engagement: 0.4 }],
      [hex(2), { weight: 0.1, engagement: 0.1 }],
    ]),
    1
  )
  assert(one.length === 1 && one[0].id === hex(1), 'limit=1 â†’ only the strongest affinity category')

  log('Phase A passed')
}

const waitFor = async (fn, timeoutMs = 15000, label = 'condition') => {
  const deadline = Date.now() + timeoutMs
  let value = await fn()
  while (!value && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150))
    value = await fn()
  }
  if (!value) throw new Error(`timed out waiting for ${label}`)
  return value
}

const runPhaseB = async () => {
  log('\n--- Phase B: category rail end-to-end (DB required) ---')

  const fixtures = createPgFixtures('rail')
  const runId = fixtures.prefix
  const user = await fixtures.user({ name: 'Rail User' })
  const coldUser = await fixtures.user({ name: 'Rail Cold' })

  // 26 active categories (so the 18-cap bites) + 1 inactive.
  // The "watched" category deliberately has the LOWEST usageCount and the
  // HIGHEST slug so the fallback order would place it dead last â€” if affinity
  // works, it must jump to FIRST.
  const watchedCat = await fixtures.category({
    name: `Rail Watched ${runId}`,
    slug: `rail-watched-zzz-${runId}`,
    usageCount: 0,
    isActive: true,
  })
  const inactiveCat = await fixtures.category({
    name: `Rail Inactive ${runId}`,
    slug: `rail-inactive-${runId}`,
    usageCount: 9999,
    isActive: false,
  })
  // Admin-pinned sticky category (usageCount 0, worst slug) â€” must STILL rank
  // first in the guest rail once the velocity fallback honors isSticky.
  const stickyCat = await fixtures.category({
    name: `Rail Sticky ${runId}`,
    slug: `rail-sticky-${runId}`,
    usageCount: 0,
    isActive: true,
    isSticky: true,
    priorityIndex: 50,
  })
  const fillerCats = []
  for (let i = 0; i < 26; i += 1) {
    fillerCats.push({
      name: `Rail Filler ${String(i).padStart(2, '0')} ${runId}`,
      slug: `rail-filler-${String(i).padStart(2, '0')}-${runId}`,
      usageCount: 26 - i,
      isActive: true,
    })
  }
  const fillerDocs = await Promise.all(fillerCats.map((row) => fixtures.category(row)))
  for (let i = 0; i < fillerDocs.length; i += 1) await adjustCategoryUsageCount(fillerDocs[i]._id, 26 - i)

  const video = await fixtures.video(user._id, {
    title: `Rail Video ${runId}`,
    slug: `rail-video-${runId}`,
    categoryIds: [watchedCat._id],
    status: 'published',
  })

  // Recent, fully-engaged watch â†’ strong recent interest in watchedCat.
  await fixtures.watchHistory(user._id, video._id, {
    progress: 120,
    duration: 180,
    completed: false,
    watchedAt: new Date(),
  })

  const allIds = [user._id, coldUser._id, watchedCat._id, inactiveCat._id, video._id, ...fillerDocs.map((d) => d._id)]

  try {
    // --- Guest: hybrid velocity fallback â€” deterministic, never personalized.
    // The velocity worker may be LIVE in this environment (it shares Redis),
    // so the guest cache is explicitly invalidated first to make the
    // fallback path deterministic. No Redis â†’ the helpers fail open to a miss.
    await invalidateGuestCategoryRail()
    const guest = await getCategoryRail({ userId: null, limit: 18 })
    assert(
      guest.metadata.cacheState === 'MISS' && guest.metadata.personalized === false,
      'guest (cache invalidated) â†’ DB fallback MISS + not personalized'
    )
    assert(
      guest.categories[0].slug === stickyCat.slug,
      'sticky category (priorityIndex 50) ranks FIRST in the guest rail'
    )
    assert(guest.categories.length === MAX_CATEGORY_RAIL_LIMIT, 'guest â†’ capped at 18 (26 actives available)')
    assert(
      !guest.categories.some((c) => c.slug === inactiveCat.slug),
      'inactive category excluded from the guest rail'
    )
    const guestSlugs = guest.categories.map((c) => c.slug)
    // The rail is served from the SHARED taxonomy (real site categories can
    // also be present and legitimately occupy slots) â€” assert the seeded
    // fillers that made the top-18 appear in the exact deterministic relative
    // order (usageCount desc, slug asc).
    const expectedFillerOrder = fillerDocs
      .slice()
      .sort((a, b) => b.usageCount - a.usageCount || a.slug.localeCompare(b.slug))
      .map((c) => c.slug)
    const presentFillers = guestSlugs.filter((slug) => expectedFillerOrder.includes(slug))
    const expectedRelative = expectedFillerOrder.filter((slug) => presentFillers.includes(slug))
    assert(
      presentFillers.join(',') === expectedRelative.join(','),
      'guest filler order = deterministic fallback (usageCount desc, slug asc)'
    )
    // Deterministic: a second guest call returns the identical order.
    const guestAgain = await getCategoryRail({ userId: null, limit: 18 })
    assert(
      guestAgain.categories.map((c) => c.slug).join(',') === guestSlugs.join(','),
      'guest ordering is stable across calls'
    )

    // --- Worker-published rail: O(1) HIT serving with exact order preserved ---
    // Simulate the categoryVelocityWorker publishing (sticky first, then a
    // velocity filler) and assert the guest read serves the payload verbatim.
    const workerRail = [
      {
        id: String(stickyCat._id),
        name: stickyCat.name,
        slug: stickyCat.slug,
        usageCount: stickyCat.usageCount ?? 0,
        isActive: true,
        isSticky: true,
        priorityIndex: 50,
        recentViewCount: 0,
      },
      {
        id: String(fillerDocs[0]._id),
        name: fillerDocs[0].name,
        slug: fillerDocs[0].slug,
        usageCount: fillerDocs[0].usageCount ?? 0,
        isActive: true,
        isSticky: false,
        priorityIndex: 0,
        recentViewCount: 4,
      },
    ]
    const storedRail = await setGuestCategoryRail(workerRail)
    assert(storedRail === true, 'worker rail published to the shared guest key')
    const hit = await getCategoryRail({ userId: null, limit: 18 })
    assert(
      hit.metadata.cacheState === 'HIT' && hit.metadata.guestVelocity === true,
      'worker-published guest rail â†’ O(1) cache HIT'
    )
    assert(
      hit.categories[0].slug === stickyCat.slug && hit.categories[1].slug === fillerDocs[0].slug,
      'HIT preserves the worker ordering exactly (sticky first)'
    )
    // Invalidation drops the published rail â€” the next guest request falls
    // back to the DB (this is the admin-toggle invalidation contract).
    const invalidated = await invalidateGuestCategoryRail()
    assert(invalidated === true, 'guest rail invalidation removed the published key')
    const afterInvalidation = await getCategoryRail({ userId: null, limit: 18 })
    assert(
      afterInvalidation.metadata.cacheState === 'MISS' && afterInvalidation.metadata.personalized === false,
      'after invalidation â†’ fresh DB fallback MISS'
    )

    // --- Authenticated with affinity: recent interest ranks FIRST ---
    const rail = await getCategoryRail({ userId: user._id.toString(), limit: 18 })
    assert(rail.metadata.personalized === true, 'user with affinity â†’ personalized=true')
    assert(
      rail.categories[0].slug === watchedCat.slug,
      'recently-watched category (lowest usage/highest slug) ranks FIRST via affinity'
    )
    assert(rail.categories.length === MAX_CATEGORY_RAIL_LIMIT, 'personalized rail capped at 18')
    assert(
      !rail.categories.some((c) => c.slug === inactiveCat.slug),
      'inactive category excluded from the personalized rail'
    )
    const railIds = rail.categories.map((c) => c.id)
    assert(new Set(railIds).size === railIds.length, 'no duplicate categories in the personalized rail')
    // Fallback fill: remaining slots come from the active taxonomy.
    assert(
      rail.categories.slice(1).every((c) => c.slug !== watchedCat.slug),
      'watched category appears exactly once'
    )

    // --- Authenticated with NO affinity â†’ safe cold-start fallback ---
    const cold = await getCategoryRail({ userId: coldUser._id.toString(), limit: 18 })
    assert(cold.metadata.personalized === false, 'user without history â†’ not personalized (cold start)')
    assert(cold.categories.length === MAX_CATEGORY_RAIL_LIMIT, 'cold-start rail still filled to 18')
    assert(
      !cold.categories.some((c) => c.slug === watchedCat.slug) ||
        cold.categories[cold.categories.length - 1].slug === watchedCat.slug,
      'cold-start ordering is pure fallback (watched category ranks last, not first)'
    )
    // Cross-user safety: user B's rail (no affinity) must not be influenced by
    // user A's cached personalized rail â€” B still gets the fallback order.
    assert(
      cold.categories.map((c) => c.slug)[0] !== watchedCat.slug,
      "user B never receives user A's affinity ordering (no cross-user cache leakage)"
    )

    // --- Admin pinning â†’ guest rail reflects it immediately (the reported
    //     scenario): updateAdminCategory invalidates the guest rail cache and
    //     the sticky/priority-ordered fallback serves the pinned category
    //     FIRST on the very next guest request.
    const pinnedCat = await updateAdminCategory(watchedCat._id.toString(), {
      isSticky: true,
      priorityIndex: 100,
    })
    assert(pinnedCat?.isSticky === true, 'admin pinning persisted (isSticky=true echoed)')
    const pinned = await getCategoryRail({ userId: null, limit: 18 })
    assert(
      pinned.categories[0].slug === watchedCat.slug,
      'admin-pinned category ranks FIRST in the guest rail immediately after pinning'
    )

    // --- Limit clamping: >18 requested â†’ 18 returned ---
    const overLimit = await getCategoryRail({ userId: user._id.toString(), limit: 500 })
    assert(overLimit.categories.length === MAX_CATEGORY_RAIL_LIMIT, 'client limit=500 â†’ server clamps to 18')

    log('Phase B passed')
  } finally {
    // Cleanup: users, categories, video, watch history for this run.
    await fixtures.cleanup()
  }
}

const run = async () => {
  await runPhaseA()

  try {
    await runPhaseB()
  } finally {
    await closeRecommendationCache()
    await closePool()
  }

  log('\nAll category rail tests passed')
}

try {
  await run()
} catch (error) {
  log('TEST FAILURE:', error.stack || error.message)
  process.exitCode = 1
} finally {
  fs.writeFileSync(
    new URL('./category-rail-test-report.txt', import.meta.url),
    lines.join('\n') + '\n'
  )
}

