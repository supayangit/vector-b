import { getPool, withTransaction, closePool } from '../src/config/pg.js'
import { deleteVideoWithDependents } from '../src/repositories/videoRepository.js'
import { deleteCommentWithReplies } from '../src/repositories/commentRepository.js'
import { deleteUserContent, deleteUsersByIds } from '../src/repositories/userRepository.js'

const apply = process.argv.includes('--apply')
const markers = ['pgtest-%', 'candidate-service-%']
const allowlistedUsers = [
  '52f3551af612c7def5cc69a1', '87ca3b8c811c0d3ae744af55', '164a9e4a129b8fa700ee3132',
  '888704c2adab0fd80660ca37', 'f4ac855cf79667237b0ef95f', '8c8e49cc5310c0b75df0b2c5',
  'c864184786b055d69714a2ba',
]
const protectedUsers = ['c879fdf13f55fd6967bc0cd2', 'ef2b1a41045e555f7edc2cfa']
const webhookFrom = '2026-11-19T13:38:00Z'
const webhookTo = '2026-11-19T14:00:00Z'
const tables = [
  ['users', '"user"'], ['sessions', '"session"'], ['accounts', '"account"'], ['verification', '"verification"'],
  ['videos', 'videos'], ['categories', 'categories'], ['tags', 'tags'], ['video_categories', 'video_categories'],
  ['video_tags', 'video_tags'], ['category_tags', 'category_tags'], ['comments', 'comments'],
  ['comment_likes', 'comment_likes'], ['interactions', 'interactions'], ['saves', 'saves'], ['reports', 'reports'],
  ['watch_history', 'watch_history'], ['telemetry', 'telemetry'], ['subscriptions', 'subscriptions'],
  ['webhook_events', 'webhook_events'], ['admin_activities', 'admin_activities'],
  ['appearance_settings', 'site_appearance_settings'],
]
const ids = async (executor, sql, values = []) => (await executor.query(sql, values)).rows.map((row) => String(row.id))
const count = async (executor, sql, values = []) => Number((await executor.query(sql, values)).rows[0].count)
const mark = (column) => `${column} LIKE ANY($1::text[])`
const equalLength = (left, right) => left.length === right.length && left.every((value) => right.includes(value))

const filterSafeDimensions = async (tx, videos, candidateCategories, candidateTags) => {
  let categories = [...candidateCategories]
  let tags = [...candidateTags]
  for (;;) {
    const nextCategories = await ids(tx, `SELECT c.id FROM categories c WHERE c.id=ANY($1::text[])
      AND NOT EXISTS (SELECT 1 FROM video_categories vc WHERE vc.category_id=c.id AND NOT vc.video_id=ANY($2::text[]))
      AND NOT EXISTS (SELECT 1 FROM category_tags ct WHERE ct.category_id=c.id AND NOT ct.tag_id=ANY($3::text[]))`, [categories, videos, tags])
    const nextTags = await ids(tx, `SELECT t.id FROM tags t WHERE t.id=ANY($1::text[])
      AND NOT EXISTS (SELECT 1 FROM video_tags vt WHERE vt.tag_id=t.id AND NOT vt.video_id=ANY($2::text[]))
      AND NOT EXISTS (SELECT 1 FROM category_tags ct WHERE ct.tag_id=t.id AND NOT ct.category_id=ANY($3::text[]))`, [tags, videos, categories])
    if (equalLength(categories, nextCategories) && equalLength(tags, nextTags)) return {
      categories, tags,
      excludedCategories: candidateCategories.length - categories.length,
      excludedTags: candidateTags.length - tags.length,
    }
    categories = nextCategories
    tags = nextTags
  }
}

const discover = async (tx) => {
  const allowUsers = await ids(tx, 'SELECT id FROM "user" WHERE id=ANY($1::text[])', [allowlistedUsers])
  const markerUsers = await ids(tx, `SELECT id FROM "user" WHERE ${mark('email')} OR ${mark('name')}`, [markers])
  const users = [...new Set([...allowUsers, ...markerUsers])].filter((id) => !protectedUsers.includes(id))
  const candidateCategories = await ids(tx, `SELECT id FROM categories WHERE ${mark('slug')} OR ${mark('name')}`, [markers])
  const candidateTags = await ids(tx, `SELECT id FROM tags WHERE ${mark('slug')} OR ${mark('name')}`, [markers])
  const videos = await ids(tx, `SELECT id FROM videos WHERE ${mark('slug')} OR ${mark('title')} OR uploader_id=ANY($2::text[])`, [markers, users])
  const safeDimensions = await filterSafeDimensions(tx, videos, candidateCategories, candidateTags)
  const { categories, tags } = safeDimensions
  const comments = await ids(tx, `WITH RECURSIVE targets(id) AS (
    SELECT id FROM comments WHERE ${mark('text')} OR user_id=ANY($2::text[]) OR video_id=ANY($3::text[])
    UNION SELECT c.id FROM comments c JOIN targets p ON c.parent_id=p.id
  ) SELECT id FROM targets`, [markers, users, videos])
  const reports = await ids(tx, `SELECT id FROM reports WHERE ${mark('description')} OR user_id=ANY($2::text[]) OR video_id=ANY($3::text[])`, [markers, users, videos])
  const activities = await ids(tx, `SELECT id FROM admin_activities WHERE ${mark('action')} OR actor_user_id=ANY($2::text[]) OR entity_id=ANY($3::text[])`, [markers, users, [...users, ...videos, ...categories, ...tags]])
  const subscriptions = await ids(tx, `SELECT id FROM subscriptions WHERE ${mark('stripe_customer_id')} OR ${mark('stripe_subscription_id')} OR user_id=ANY($2::text[])`, [markers, users])
  const webhooks = await ids(tx, `SELECT id FROM webhook_events WHERE ${mark('stripe_event_id')} OR ${mark('type')} OR (created_at >= $2 AND created_at < $3)`, [markers, webhookFrom, webhookTo])
  const telemetry = await ids(tx, `SELECT id FROM telemetry WHERE ${mark('session_token')} OR video_id=ANY($2::text[]) OR user_id=ANY($3::text[])`, [markers, videos, users])
  const verifications = await ids(tx, `SELECT id FROM "verification" WHERE ${mark('identifier')} OR ${mark('value')} OR identifier IN (SELECT email FROM "user" WHERE id=ANY($2::text[]))`, [markers, users])
  const sessions = await ids(tx, `SELECT id FROM "session" WHERE "userId"=ANY($1::text[]) OR token LIKE ANY($2::text[])`, [users, markers])
  const accounts = await ids(tx, `SELECT id FROM "account" WHERE "userId"=ANY($1::text[]) OR "accountId" LIKE ANY($2::text[])`, [users, markers])
  const interactions = await ids(tx, 'SELECT id FROM interactions WHERE user_id=ANY($1::text[]) OR video_id=ANY($2::text[])', [users, videos])
  const saves = await ids(tx, 'SELECT id FROM saves WHERE user_id=ANY($1::text[]) OR video_id=ANY($2::text[])', [users, videos])
  const history = await ids(tx, 'SELECT id FROM watch_history WHERE user_id=ANY($1::text[]) OR video_id=ANY($2::text[])', [users, videos])
  const likes = await ids(tx, `SELECT id FROM comment_likes WHERE user_id=ANY($1::text[]) OR comment_id=ANY($2::text[])`, [users, comments])
  const appearance = await ids(tx, `SELECT id FROM site_appearance_settings WHERE updated_by=ANY($1::text[])`, [users])
  const links = {
    video_categories: await ids(tx, `SELECT video_id AS id FROM video_categories WHERE video_id=ANY($1::text[]) OR category_id=ANY($2::text[])`, [videos, categories]),
    video_tags: await ids(tx, `SELECT video_id AS id FROM video_tags WHERE video_id=ANY($1::text[]) OR tag_id=ANY($2::text[])`, [videos, tags]),
    category_tags: await ids(tx, `SELECT category_id AS id FROM category_tags WHERE category_id=ANY($1::text[]) OR tag_id=ANY($2::text[])`, [categories, tags]),
  }
  return { users, categories, tags, candidateCategories, candidateTags,
    excludedCategories: safeDimensions.excludedCategories, excludedTags: safeDimensions.excludedTags,
    videos, comments, reports, activities, subscriptions, webhooks, telemetry, verifications, sessions, accounts, interactions, saves, history, likes, appearance, links }
}

const exactCounts = async (tx, t) => {
  const values = {
    users: t.users.length, sessions: t.sessions.length, accounts: t.accounts.length, verification: t.verifications.length,
    videos: t.videos.length, categories: t.categories.length, tags: t.tags.length,
    video_categories: 0, video_tags: 0, category_tags: 0, comments: t.comments.length, comment_likes: t.likes.length,
    interactions: t.interactions.length, saves: t.saves.length, reports: t.reports.length, watch_history: t.history.length,
    telemetry: t.telemetry.length, subscriptions: t.subscriptions.length, webhook_events: t.webhooks.length,
    admin_activities: t.activities.length, appearance_settings: t.appearance.length,
  }
  const linkQueries = [
    ['video_categories', 'video_categories', '(video_id=ANY($1::text[]) OR category_id=ANY($2::text[]))', [t.videos, t.categories]],
    ['video_tags', 'video_tags', '(video_id=ANY($1::text[]) OR tag_id=ANY($2::text[]))', [t.videos, t.tags]],
    ['category_tags', 'category_tags', '(category_id=ANY($1::text[]) OR tag_id=ANY($2::text[]))', [t.categories, t.tags]],
  ]
  for (const [key, table, where, params] of linkQueries) values[key] = await count(tx, `SELECT count(*)::int AS count FROM ${table} WHERE ${where}`, params)
  return values
}

const targetPredicate = (table, alias, t, offset = 1) => {
  const specs = {
    'user': [`${alias}.id=ANY($${offset}::text[])`, [t.users]],
    'session': [`${alias}.id=ANY($${offset}::text[])`, [t.sessions]],
    'account': [`${alias}.id=ANY($${offset}::text[])`, [t.accounts]],
    'verification': [`${alias}.id=ANY($${offset}::text[])`, [t.verifications]],
    videos: [`${alias}.id=ANY($${offset}::text[])`, [t.videos]],
    categories: [`${alias}.id=ANY($${offset}::text[])`, [t.categories]],
    tags: [`${alias}.id=ANY($${offset}::text[])`, [t.tags]],
    comments: [`${alias}.id=ANY($${offset}::text[])`, [t.comments]],
    comment_likes: [`${alias}.id=ANY($${offset}::text[])`, [t.likes]],
    interactions: [`${alias}.id=ANY($${offset}::text[])`, [t.interactions]],
    saves: [`${alias}.id=ANY($${offset}::text[])`, [t.saves]],
    reports: [`${alias}.id=ANY($${offset}::text[])`, [t.reports]],
    watch_history: [`${alias}.id=ANY($${offset}::text[])`, [t.history]],
    telemetry: [`${alias}.id=ANY($${offset}::text[])`, [t.telemetry]],
    subscriptions: [`${alias}.id=ANY($${offset}::text[])`, [t.subscriptions]],
    webhook_events: [`${alias}.id=ANY($${offset}::text[])`, [t.webhooks]],
    admin_activities: [`${alias}.id=ANY($${offset}::text[])`, [t.activities]],
    site_appearance_settings: [`${alias}.id=ANY($${offset}::text[])`, [t.appearance]],
    video_categories: [`${alias}.video_id=ANY($${offset}::text[]) OR ${alias}.category_id=ANY($${offset + 1}::text[])`, [t.videos, t.categories]],
    video_tags: [`${alias}.video_id=ANY($${offset}::text[]) OR ${alias}.tag_id=ANY($${offset + 1}::text[])`, [t.videos, t.tags]],
    category_tags: [`${alias}.category_id=ANY($${offset}::text[]) OR ${alias}.tag_id=ANY($${offset + 1}::text[])`, [t.categories, t.tags]],
  }
  return specs[table] || ['false', []]
}

const quoteIdent = (value) => `"${String(value).replaceAll('"', '""')}"`
const foreignKeys = async (tx) => {
  const { rows } = await tx.query(`SELECT child.relname AS child_table, child_col.attname AS child_column,
      parent.relname AS parent_table, parent_col.attname AS parent_column,
      fk.conname AS constraint_name, child_key.ordinality AS ordinal_position
    FROM pg_constraint fk
    JOIN pg_class child ON child.oid=fk.conrelid
    JOIN pg_namespace child_ns ON child_ns.oid=child.relnamespace
    JOIN pg_class parent ON parent.oid=fk.confrelid
    CROSS JOIN LATERAL unnest(fk.conkey) WITH ORDINALITY AS child_key(attnum,ordinality)
    JOIN LATERAL unnest(fk.confkey) WITH ORDINALITY AS parent_key(attnum,ordinality) ON parent_key.ordinality=child_key.ordinality
    JOIN pg_attribute child_col ON child_col.attrelid=child.oid AND child_col.attnum=child_key.attnum
    JOIN pg_attribute parent_col ON parent_col.attrelid=parent.oid AND parent_col.attnum=parent_key.attnum
    WHERE fk.contype='f' AND child_ns.nspname='public'
    ORDER BY child.relname,fk.conname,child_key.ordinality`)
  const grouped = new Map()
  for (const row of rows) {
    const key = `${row.child_table}.${row.constraint_name}`
    const item = grouped.get(key) || { child: row.child_table, parent: row.parent_table, constraint: row.constraint_name, childCols: [], parentCols: [] }
    item.childCols.push(row.child_column); item.parentCols.push(row.parent_column); grouped.set(key, item)
  }
  return [...grouped.values()]
}

const dependencyReport = async (tx, t, print = true) => {
  const results = []
  for (const fk of await foreignKeys(tx)) {
    const childSpec = targetPredicate(fk.child, 'c', t, 1)
    const parentOffset = childSpec[1].length + 1
    const parentSpec = targetPredicate(fk.parent, 'p', t, parentOffset)
    if (childSpec[0] === 'false' && parentSpec[0] === 'false') continue
    const join = fk.childCols.map((column, index) => `c.${quoteIdent(column)}=p.${quoteIdent(fk.parentCols[index])}`).join(' AND ')
    const childExpr = childSpec[0] === 'false' ? 'false' : `(${childSpec[0]})`
    const parentExpr = parentSpec[0] === 'false' ? 'false' : `(${parentSpec[0]})`
    const sql = `SELECT count(*) FILTER (WHERE ${childExpr} AND NOT ${parentExpr})::int AS outgoing,
      count(*) FILTER (WHERE NOT ${childExpr} AND ${parentExpr})::int AS incoming
      FROM ${quoteIdent(fk.child)} c JOIN ${quoteIdent(fk.parent)} p ON ${join}`
    const { rows } = await tx.query(sql, [...childSpec[1], ...parentSpec[1]])
    const outgoing = rows[0].outgoing || 0, incoming = rows[0].incoming || 0
    if (outgoing || incoming) results.push({ child: fk.child, parent: fk.parent, outgoing, incoming })
  }
  if (print) {
    console.log('dependency direction (delete-set child → protected parent is allowed; protected child → delete-set parent blocks):')
    for (const row of results) {
      if (row.outgoing) console.log(`${row.child} → ${row.parent}: delete-set→protected ${row.outgoing}`)
      if (row.incoming) console.log(`${row.child} → ${row.parent}: protected→delete-set ${row.incoming}`)
    }
    if (!results.length) console.log('no FK edges cross the delete-set boundary')
  }
  return results
}

const safetyChecks = async (tx, t, { print = true } = {}) => {
  const errors = []
  const protectedUserOverlap = await count(tx, 'SELECT count(*)::int count FROM "user" WHERE id=ANY($1::text[]) AND id=ANY($2::text[])', [t.users, protectedUsers])
  if (protectedUserOverlap) errors.push('delete-set includes a protected account')
  const userShapes = await tx.query(`SELECT email LIKE ANY($2::text[]) AS marker_email, name LIKE ANY($2::text[]) AS marker_name FROM "user" WHERE id=ANY($1::text[]) ORDER BY id`, [t.users, markers])
  if (print) {
    console.log(`allowlisted/marker users: ${t.users.length}; marker-shaped emails: ${userShapes.rows.filter((row) => row.marker_email).length}`)
    userShapes.rows.forEach((row, index) => console.log(`delete-set user ${index + 1}: marker-shaped email=${row.marker_email ? 'yes' : 'no'}, name=${row.marker_name ? 'yes' : 'no'}`))
  }
  const keepMarker = await count(tx, `SELECT count(*)::int count FROM "user" WHERE id=ANY($1::text[]) AND (email LIKE ANY($2::text[]) OR name LIKE ANY($2::text[]))`, [protectedUsers, markers])
  if (keepMarker) errors.push('a protected real account carries the test marker')
  const protectedThumbnail = await count(tx, `SELECT count(*)::int count FROM categories WHERE thumbnail_video_id=ANY($1::text[]) AND NOT id=ANY($2::text[])`, [t.videos, t.categories])
  if (protectedThumbnail) errors.push('protected category thumbnail references a target video')
  const targetCommentChangesProtectedVideo = await count(tx, `SELECT count(*)::int count FROM comments WHERE id=ANY($1::text[]) AND NOT video_id=ANY($2::text[])`, [t.comments, t.videos])
  if (targetCommentChangesProtectedVideo) errors.push('target comment deletion would change a protected video counter')
  const targetInteractionChangesProtectedVideo = await count(tx, `SELECT count(*)::int count FROM interactions WHERE id=ANY($1::text[]) AND NOT video_id=ANY($2::text[]) AND interaction IN ('liked','disliked')`, [t.interactions, t.videos])
  if (targetInteractionChangesProtectedVideo) errors.push('target user interaction deletion would change a protected video counter')
  const targetReplyChangesProtectedComment = await count(tx, `SELECT count(*)::int count FROM comments WHERE id=ANY($1::text[]) AND parent_id IS NOT NULL AND NOT parent_id=ANY($1::text[])`, [t.comments])
  if (targetReplyChangesProtectedComment) errors.push('target reply deletion would change a protected comment counter')
  const targetLikeChangesProtectedComment = await count(tx, `SELECT count(*)::int count FROM comment_likes cl WHERE cl.id=ANY($1::text[]) AND cl.liked IS DISTINCT FROM false AND NOT cl.comment_id=ANY($2::text[])`, [t.likes, t.comments])
  if (targetLikeChangesProtectedComment) errors.push('target comment-like deletion would change a protected comment counter')
  if (t.appearance.length) errors.push('target appearance row is global and cannot be safely restored')
  const webhookOutside = await count(tx, `SELECT count(*)::int count FROM webhook_events WHERE id=ANY($1::text[]) AND NOT (created_at >= $2 AND created_at < $3 OR stripe_event_id LIKE ANY($4::text[]) OR type LIKE ANY($4::text[]))`, [t.webhooks, webhookFrom, webhookTo, markers])
  if (webhookOutside) errors.push('webhook target falls outside the authorized marker/window set')
  const edges = await dependencyReport(tx, t, print)
  const incoming = edges.filter((edge) => edge.incoming > 0)
  if (incoming.length) errors.push(`${incoming.length} protected row dependency edge(s) point to delete-set rows`)
  if (print) {
    console.log(`excluded marker dimensions: categories=${t.excludedCategories}, tags=${t.excludedTags}`)
    console.log(`allowed delete-set link rows to protected dimensions: video_categories=${await count(tx, 'SELECT count(*)::int count FROM video_categories WHERE video_id=ANY($1::text[]) AND NOT category_id=ANY($2::text[])', [t.videos, t.categories])}, video_tags=${await count(tx, 'SELECT count(*)::int count FROM video_tags WHERE video_id=ANY($1::text[]) AND NOT tag_id=ANY($2::text[])', [t.videos, t.tags])}`)
    for (const error of errors) console.log(`blocked: ${error}`)
  }
  return errors
}

const createdColumn = async (tx, table) => {
  const physical = table.replaceAll('"', '')
  const { rows } = await tx.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name IN ('created_at','createdAt')`, [physical])
  return rows[0]?.column_name || null
}

const snapshot = async (tx, t) => {
  const result = {}
  for (const [label, tableSql] of tables) {
    const table = tableSql.replaceAll('"', '')
    const spec = targetPredicate(table, 'r', t)
    const where = spec[0] === 'false' ? 'true' : `NOT (${spec[0]})`
    const created = await createdColumn(tx, table)
    const createdSelect = created ? `min(r.${quoteIdent(created)}) AS first_created,max(r.${quoteIdent(created)}) AS last_created` : 'NULL::timestamptz AS first_created,NULL::timestamptz AS last_created'
    const checksumRow = table === 'categories' || table === 'tags' ? `(to_jsonb(r)-'usage_count')` : 'to_jsonb(r)'
    const { rows } = await tx.query(`SELECT count(*)::int AS count,${createdSelect},md5(COALESCE(string_agg(${checksumRow}::text,E'\\n' ORDER BY ${checksumRow}::text),'')) AS checksum FROM ${tableSql} r WHERE ${where}`, spec[1])
    result[label] = rows[0]
  }
  return result
}

const dimensionSnapshot = async (tx, t) => {
  const result = { categories: [], tags: [] }
  for (const [table, targetIds, linkTable, linkColumn] of [
    ['categories', t.categories, 'video_categories', 'category_id'],
    ['tags', t.tags, 'video_tags', 'tag_id'],
  ]) {
    const { rows } = await tx.query(`SELECT d.id,d.usage_count,d.updated_at::text AS updated_at,md5((to_jsonb(d)-'usage_count')::text) AS checksum
      FROM ${table} d JOIN ${linkTable} l ON l.${linkColumn}=d.id
      WHERE l.video_id=ANY($1::text[]) AND NOT d.id=ANY($2::text[]) GROUP BY d.id`, [t.videos, targetIds])
    result[table] = rows
  }
  return result
}

const baselineSnapshot = async (tx) => {
  const cutoff = '2026-11-19T13:38:00Z'
  const result = {}
  for (const [label, table, created] of [['users', '"user"', '"createdAt"'], ['subscriptions', 'subscriptions', 'created_at'], ['webhook_events', 'webhook_events', 'created_at']]) {
    const { rows } = await tx.query(`SELECT count(*)::int AS count,min(${created}) AS first_created,max(${created}) AS last_created FROM ${table} WHERE ${created} < $1`, [cutoff])
    result[label] = rows[0]
  }
  const { rows } = await tx.query(`SELECT count(*)::int AS count,count(*) FILTER (WHERE email LIKE ANY($2::text[]) OR name LIKE ANY($2::text[]))::int AS marker_count FROM "user" WHERE id=ANY($1::text[])`, [protectedUsers, markers])
  result.protectedAccounts = rows[0]
  return result
}

const printProtectedSnapshot = (snapshot) => {
  console.log('protected rows by table (count and creation range; no row values):')
  for (const [table] of tables) {
    const row = snapshot[table]
    console.log(`${table}: ${row.count}; ${row.first_created || 'no created timestamp'}..${row.last_created || 'no created timestamp'}`)
  }
}

const printBaseline = (snapshot, stage) => {
  console.log(`${stage} baseline rows before cutoff:`)
  for (const label of ['users', 'subscriptions', 'webhook_events']) {
    const row = snapshot[label]
    console.log(`${label}: ${row.count}; ${row.first_created || 'none'}..${row.last_created || 'none'}`)
  }
  console.log(`${stage} protected accounts: ${snapshot.protectedAccounts.count - snapshot.protectedAccounts.marker_count}/2 present without marker`)
}

const deleteTargets = async (tx, t) => {
  const del = async (table, ids) => { if (ids.length) await tx.query(`DELETE FROM ${table} WHERE id=ANY($1::text[])`, [ids]) }
  await del('webhook_events', t.webhooks)
  await del('admin_activities', t.activities)
  await del('subscriptions', t.subscriptions)
  await del('telemetry', t.telemetry)
  await del('reports', t.reports)
  for (const id of t.comments) await deleteCommentWithReplies(id, tx)
  for (const id of t.videos) await deleteVideoWithDependents(id, tx)
  if (t.interactions.length) await tx.query('DELETE FROM interactions WHERE id=ANY($1::text[])', [t.interactions])
  if (t.saves.length) await tx.query('DELETE FROM saves WHERE id=ANY($1::text[])', [t.saves])
  if (t.history.length) await tx.query('DELETE FROM watch_history WHERE id=ANY($1::text[])', [t.history])
  if (t.categories.length) await tx.query('DELETE FROM categories WHERE id=ANY($1::text[])', [t.categories])
  if (t.tags.length) await tx.query('DELETE FROM tags WHERE id=ANY($1::text[])', [t.tags])
  if (t.users.length) {
    for (const id of t.users) await deleteUserContent(id, tx)
    await deleteUsersByIds(t.users, tx)
  }
  await del('"verification"', t.verifications)
}

const recomputeProtectedDimensionCounters = async (tx, before) => {
  let changed = 0
  await tx.query('ALTER TABLE categories DISABLE TRIGGER categories_set_updated_at')
  await tx.query('ALTER TABLE tags DISABLE TRIGGER tags_set_updated_at')
  try {
    for (const [table, linkTable, linkColumn] of [
      ['categories', 'video_categories', 'category_id'],
      ['tags', 'video_tags', 'tag_id'],
    ]) {
      for (const row of before[table]) {
        const actual = await count(tx, `SELECT count(*)::int count FROM ${linkTable} WHERE ${linkColumn}=$1`, [row.id])
        if (Number(row.usage_count) !== actual) changed++
        await tx.query(`UPDATE ${table} SET usage_count=$2,updated_at=$3 WHERE id=$1`, [row.id, actual, row.updated_at])
        const { rows } = await tx.query(`SELECT md5((to_jsonb(d)-'usage_count')::text) AS checksum,usage_count FROM ${table} d WHERE id=$1`, [row.id])
        if (!rows[0] || rows[0].checksum !== row.checksum || Number(rows[0].usage_count) !== actual) {
          throw Object.assign(new Error(`protected ${table} checksum/counter verification failed (checksum=${rows[0]?.checksum === row.checksum}, counter=${Number(rows[0]?.usage_count) === actual})`), { code: 'SAFE_REFUSAL' })
        }
      }
    }
  } finally {
    await tx.query('ALTER TABLE categories ENABLE TRIGGER categories_set_updated_at')
    await tx.query('ALTER TABLE tags ENABLE TRIGGER tags_set_updated_at')
  }
  return changed
}

const assertProtectedUnchanged = (before, after) => {
  for (const [table] of tables) {
    const a = before[table], b = after[table]
    if (Number(a.count) !== Number(b.count) || a.first_created?.getTime() !== b.first_created?.getTime() || a.last_created?.getTime() !== b.last_created?.getTime() || a.checksum !== b.checksum) {
      throw Object.assign(new Error(`protected rows changed in ${table}`), { code: 'SAFE_REFUSAL' })
    }
  }
}

const assertTargetsGone = async (tx, t) => {
  for (const [table, targetIds] of [
    ['"user"', t.users], ['"session"', t.sessions], ['"account"', t.accounts], ['"verification"', t.verifications],
    ['videos', t.videos], ['categories', t.categories], ['tags', t.tags], ['comments', t.comments], ['comment_likes', t.likes],
    ['interactions', t.interactions], ['saves', t.saves], ['reports', t.reports], ['watch_history', t.history],
    ['telemetry', t.telemetry], ['subscriptions', t.subscriptions], ['webhook_events', t.webhooks], ['admin_activities', t.activities],
  ]) {
    if (targetIds.length && await count(tx, `SELECT count(*)::int count FROM ${table} WHERE id=ANY($1::text[])`, [targetIds])) {
      throw Object.assign(new Error(`delete-set rows remain in ${table}`), { code: 'SAFE_REFUSAL' })
    }
  }
}

try {
  const pool = getPool()
  let target = await discover(pool)
  const before = await snapshot(pool, target)
  const protectedDimensions = await dimensionSnapshot(pool, target)
  const protectedBeforeBaseline = await baselineSnapshot(pool)
  let counts = await exactCounts(pool, target)
  let errors = await safetyChecks(pool, target)
  console.log(`${apply ? 'APPLY' : 'DRY-RUN'} marker + explicit allowlist sweep (marker=pgtest-/legacy candidate-service-)`)
  console.log(`allowlist users present: ${target.users.filter((id) => allowlistedUsers.includes(id)).length}/7; absent: ${7-target.users.filter((id) => allowlistedUsers.includes(id)).length}`)
  console.log(`marker dimensions excluded due to protected dependencies: categories=${target.excludedCategories}, tags=${target.excludedTags}`)
  console.log(`protected dimensions linked by marker videos (counter snapshots): categories=${protectedDimensions.categories.length}, tags=${protectedDimensions.tags.length}`)
  printProtectedSnapshot(before)
  printBaseline(protectedBeforeBaseline, 'before')
  console.log('delete-set rows by table:')
  for (const [table] of tables) console.log(`${table}: ${counts[table] || 0}`)
  console.log(`safety checks: ${errors.length ? 'BLOCKED' : 'PASS'}${errors.length ? ` (${errors.length} protected-link/ownership issue(s))` : ''}`)
  if (errors.length) for (const error of errors) console.log(`blocked: ${error}`)
  if (apply && errors.length === 0) {
    let recomputedCounters = 0
    await withTransaction(async (tx) => {
      target = await discover(tx)
      errors = await safetyChecks(tx, target, { print: false })
      if (errors.length) throw Object.assign(new Error('preflight changed before transaction'), { code: 'SAFE_REFUSAL' })
      counts = await exactCounts(tx, target)
      const protectedBefore = await snapshot(tx, target)
      assertProtectedUnchanged(before, protectedBefore)
      const dimensionsBefore = await dimensionSnapshot(tx, target)
      await deleteTargets(tx, target)
      recomputedCounters = await recomputeProtectedDimensionCounters(tx, dimensionsBefore)
      await assertTargetsGone(tx, target)
      const remainingEdges = await dependencyReport(tx, target, false)
      if (remainingEdges.some((edge) => edge.incoming > 0)) throw Object.assign(new Error('foreign key still references a delete-set row'), { code: 'SAFE_REFUSAL' })
      const protectedAfter = await snapshot(tx, target)
      assertProtectedUnchanged(protectedBefore, protectedAfter)
      const baselineAfter = await baselineSnapshot(tx)
      if (JSON.stringify(baselineAfter) !== JSON.stringify(protectedBeforeBaseline)) throw Object.assign(new Error('protected baseline rows changed'), { code: 'SAFE_REFUSAL' })
    })
    const after = await snapshot(pool, target)
    console.log('before/after counts:')
    for (const [table] of tables) console.log(`${table}: protected ${before[table].count} -> ${after[table].count}; created ${before[table].first_created || 'none'}..${before[table].last_created || 'none'} -> ${after[table].first_created || 'none'}..${after[table].last_created || 'none'}; checksum unchanged=${before[table].checksum === after[table].checksum ? 'yes' : 'no'}`)
    console.log(`protected category/tag counters recomputed: ${recomputedCounters}`)
    printBaseline(await baselineSnapshot(pool), 'after')
    target = await discover(pool)
    counts = await exactCounts(pool, target)
    console.log(`actionable marker/allowlist rows remaining: ${Object.values(counts).reduce((sum, n) => sum + n, 0)}`)
    console.log(`excluded marker dimensions remaining: categories=${target.excludedCategories}, tags=${target.excludedTags}`)
    const protectedCounts = await count(pool, `SELECT count(*)::int count FROM "user" WHERE id=ANY($1::text[])`, [protectedUsers])
    const protectedMarker = await count(pool, `SELECT count(*)::int count FROM "user" WHERE id=ANY($1::text[]) AND (email LIKE ANY($2::text[]) OR name LIKE ANY($2::text[]))`, [protectedUsers, markers])
    console.log(`protected real accounts present without marker: ${protectedCounts - protectedMarker}/2`)
  }
  console.log(`mode complete; ${Object.values(counts).reduce((sum,n)=>sum+n,0)} rows in current delete set`)
} catch (error) {
  const safeMessage = String(error?.message || '').replace(/\b[0-9a-f]{24}\b/gi, '[id]').replace(/(?:postgres(?:ql)?:\/\/)[^\s]+/gi, '[redacted]')
  console.error(`test-data sweep failed (code=${error?.code || 'SAFE_REFUSAL'}${safeMessage ? `, message=${safeMessage}` : ''})`)
  process.exitCode = 1
} finally {
  await closePool()
}
