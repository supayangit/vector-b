import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { closePool, getPool } from '../config/pg.js'
import { randomUUID } from 'node:crypto'
import { generateId } from '../utils/id.js'
import { assertMigrationChecksums, sha256 } from '../../scripts/migration-checksum.js'

const expectedTables = [
  'user', 'session', 'account', 'verification', 'videos', 'categories', 'tags',
  'category_tags', 'video_categories', 'video_tags', 'comments', 'comment_likes',
  'interactions', 'saves', 'reports', 'watch_history', 'telemetry',
  'site_appearance_settings', 'subscriptions', 'webhook_events', 'admin_activities',
  'speakers', 'images', 'speaker_photos', 'quotes', 'quote_tags', 'corrections', 'news_reports',
]
const expectedIndexes = [
  'user_billing_stripe_customer_uidx', 'user_billing_tier_idx',
  'videos_popular_feed_idx', 'videos_stale_processing_idx', 'categories_rail_order_idx',
  'comments_video_parent_created_id_idx', 'watch_history_user_watched_at_idx',
  'telemetry_last_activity_at_idx', 'subscriptions_stripe_customer_id_idx',
  'videos_title_trgm_idx', 'videos_description_trgm_idx', 'categories_name_trgm_idx', 'tags_name_trgm_idx',
  'quotes_one_published_lead_uidx', 'videos_quote_id_uidx', 'speaker_photos_one_default_uidx',
  'news_reports_status_created_id_idx', 'news_reports_quote_id_idx',
]
const expectedDeleteRules = [
  ['comments', 'video_id', 'CASCADE'], ['comments', 'user_id', 'CASCADE'],
  ['comment_likes', 'user_id', 'CASCADE'],
  ['interactions', 'user_id', 'CASCADE'], ['interactions', 'video_id', 'CASCADE'],
  ['saves', 'user_id', 'CASCADE'], ['saves', 'video_id', 'CASCADE'],
  ['reports', 'user_id', 'CASCADE'], ['reports', 'video_id', 'CASCADE'],
  ['watch_history', 'user_id', 'CASCADE'], ['watch_history', 'video_id', 'CASCADE'],
  ['telemetry', 'video_id', 'CASCADE'],
  ['site_appearance_settings', 'updated_by', 'SET NULL'],
  ['speaker_photos', 'speaker_id', 'NO ACTION'], ['speaker_photos', 'image_id', 'NO ACTION'],
  ['quote_tags', 'quote_id', 'CASCADE'], ['quote_tags', 'tag_id', 'CASCADE'],
  ['videos', 'quote_id', 'SET NULL'],
  ['news_reports', 'user_id', 'CASCADE'], ['news_reports', 'quote_id', 'CASCADE'], ['news_reports', 'reviewed_by', 'SET NULL'],
]

const client = await getPool().connect()
const migrationDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations')
let transactionOpen = false
let assertionCount = 0
const baselineCounts = new Map()
const check = (condition, message) => { assertionCount += 1; assert.ok(condition, message) }
const expectConstraintFailure = async (sql, params = []) => {
  await client.query('SAVEPOINT expected_constraint_failure')
  let rejected = false
  try { await client.query(sql, params) } catch { rejected = true }
  await client.query('ROLLBACK TO SAVEPOINT expected_constraint_failure')
  await client.query('RELEASE SAVEPOINT expected_constraint_failure')
  check(rejected, `constraint rejects: ${sql.slice(0, 80)}`)
}
const insertUser = async (id, email) => client.query(
  'INSERT INTO "user" (id, name, email) VALUES ($1, $2, $3)', [id, 'Schema Test', email]
)
const insertVideo = async (id, slug, uploaderId) => client.query(
  'INSERT INTO videos (id, title, slug, uploader_id) VALUES ($1, $2, $3, $4)', [id, 'Schema Test Video', slug, uploaderId]
)

try {
  const tables = await client.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)
  const tableNames = new Set(tables.rows.map((row) => row.tablename))
  for (const table of expectedTables) check(tableNames.has(table), `table exists: ${table}`)
  check(!tableNames.has('users'), 'no second application users table exists')
  // Neon may contain unrelated pre-existing application data. Record row
  // counts before the rollback test and verify the transaction changes none.
  for (const table of expectedTables) {
    const identifier = `"${table.replaceAll('"', '""')}"`
    const baseline = await client.query(`SELECT count(*) AS count FROM ${identifier}`)
    baselineCounts.set(table, Number(baseline.rows[0].count))
  }

  const indexes = await client.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`)
  const indexNames = new Set(indexes.rows.map((row) => row.indexname))
  for (const index of expectedIndexes) check(indexNames.has(index), `index exists: ${index}`)
  const leadIndex = await client.query(`SELECT indexdef FROM pg_indexes WHERE indexname='quotes_one_published_lead_uidx'`)
  check(leadIndex.rows[0]?.indexdef?.includes("status = 'published'") && leadIndex.rows[0]?.indexdef?.includes('is_lead'), 'only one published lead is indexed')
  const postLink = await client.query(`
    SELECT tc.constraint_name, rc.delete_rule
    FROM information_schema.table_constraints tc
    JOIN information_schema.referential_constraints rc USING (constraint_catalog,constraint_schema,constraint_name)
    WHERE tc.table_schema='public' AND tc.table_name='videos' AND tc.constraint_name='videos_quote_id_fkey'
  `)
  check(postLink.rows[0]?.delete_rule === 'SET NULL', 'video post link detaches when a post is deleted')
  const trigramExtension = await client.query(`SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname='pg_trgm') AS installed`)
  check(trigramExtension.rows[0].installed === true, 'pg_trgm extension is installed')
  const stripeIndex = await client.query(`
    SELECT i.indisunique, pg_get_expr(i.indpred, i.indrelid) AS predicate
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    WHERE c.relname = 'user_billing_stripe_customer_uidx'
  `)
  check(stripeIndex.rows[0]?.indisunique === true && stripeIndex.rows[0]?.predicate?.includes('IS NOT NULL'), 'Stripe customer index is partial and unique')

  const authColumns = await client.query(`
    SELECT table_name, column_name, data_type, is_nullable
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name IN ('user','session','account','verification')
  `)
  const authColumnMap = new Map(authColumns.rows.map((row) => [`${row.table_name}.${row.column_name}`, row]))
  for (const column of ['user.id','session.id','account.id','verification.id','session.userId','account.userId']) {
    check(authColumnMap.get(column)?.data_type === 'text', `${column} is TEXT`)
  }
  const draftColumns = await client.query(`SELECT column_name,is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name='quotes' AND column_name=ANY($1::text[])`, [['headline','quote_original','original_lang','context','speaker_id','category_id']])
  check(draftColumns.rows.length === 6 && draftColumns.rows.every((row) => row.is_nullable === 'YES'), 'draft post fields may be incomplete')
  for (const field of ['role','age','gender','country','isActive','billing']) check(authColumnMap.has(`user.${field}`), `Better Auth user field exists: ${field}`)

  await client.query('BEGIN')
  transactionOpen = true
  const deleteRules = await client.query(`
    SELECT tc.table_name, kcu.column_name, ccu.table_name AS foreign_table_name,
      ccu.column_name AS foreign_column_name, rc.delete_rule
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON tc.constraint_name=kcu.constraint_name AND tc.constraint_schema=kcu.constraint_schema
    JOIN information_schema.constraint_column_usage ccu
      ON tc.constraint_name=ccu.constraint_name AND tc.constraint_schema=ccu.constraint_schema
    JOIN information_schema.referential_constraints rc
      ON rc.constraint_name=tc.constraint_name AND rc.constraint_schema=tc.constraint_schema
    WHERE tc.constraint_type='FOREIGN KEY' AND tc.constraint_schema='public'
  `)
  const deleteRuleMap = new Map(deleteRules.rows.map((row) => [`${row.table_name}.${row.column_name}`, row.delete_rule]))
  for (const [table, column, rule] of expectedDeleteRules) {
    check(deleteRuleMap.get(`${table}.${column}`) === rule, `${table}.${column} ON DELETE ${rule}`)
  }
  const updatedByRule = deleteRules.rows.find((row) => row.table_name === 'site_appearance_settings' && row.column_name === 'updated_by')
  check(updatedByRule?.foreign_table_name === 'user' && updatedByRule.foreign_column_name === 'id', 'appearance updated_by references user.id')

  const userId = generateId()
  const reviewerId = generateId()
  const freeUserId = generateId()
  const videoId = generateId()
  const thumbnailVideoId = generateId()
  const categoryId = generateId()
  const tagId = generateId()
  const commentId = generateId()
  const replyId = generateId()
  const likeId = generateId()
  const reportId = generateId()
  const newsReportId = generateId()
  const quoteId = randomUUID()
  const telemetryId = generateId()
  const appearanceId = 'global'

  await insertUser(userId, `schema-${userId}@example.invalid`)
  await insertUser(reviewerId, `schema-${reviewerId}@example.invalid`)
  await insertUser(freeUserId, `schema-${freeUserId}@example.invalid`)
  await expectConstraintFailure('INSERT INTO "user" (id,name,email) VALUES ($1,$2,$3)', [generateId(), 'Duplicate Email', `schema-${userId}@example.invalid`])
  const customerId = `cus_${userId}`
  await client.query(`UPDATE "user" SET billing=jsonb_set(billing,'{stripeCustomerId}',to_jsonb($2::text)) WHERE id=$1`, [userId, customerId])
  await expectConstraintFailure(`INSERT INTO "user" (id,name,email,billing) VALUES ($1,$2,$3,$4::jsonb)`, [generateId(), 'Duplicate Customer', `customer-${generateId()}@example.invalid`, JSON.stringify({ stripeCustomerId: customerId })])
  await insertVideo(videoId, `schema-${videoId}`, userId)
  await expectConstraintFailure('INSERT INTO videos (id,title,slug,uploader_id) VALUES ($1,$2,$3,$4)', [generateId(), 'orphan', `orphan-${generateId()}`, generateId()])
  await expectConstraintFailure('INSERT INTO videos (id,title,slug,uploader_id) VALUES ($1,$2,$3,$4)', [generateId(), 'duplicate slug', `schema-${videoId}`, userId])
  await expectConstraintFailure('UPDATE videos SET processing_progress = 101 WHERE id = $1', [videoId])
  await expectConstraintFailure('INSERT INTO "user" (id,name,email,gender) VALUES ($1,$2,$3,$4)', [generateId(), 'Invalid Gender', `invalid-${generateId()}@example.invalid`, 'invalid'])

  await client.query('INSERT INTO categories (id,name,slug) VALUES ($1,$2,$3)', [categoryId, 'Schema Category', `category-${categoryId}`])
  await client.query('INSERT INTO tags (id,name,slug) VALUES ($1,$2,$3)', [tagId, 'Schema Tag', `tag-${tagId}`])
  await client.query('INSERT INTO category_tags (category_id,tag_id,position) VALUES ($1,$2,0)', [categoryId, tagId])
  await expectConstraintFailure('INSERT INTO category_tags (category_id,tag_id,position) VALUES ($1,$2,0)', [categoryId, tagId])
  await client.query('INSERT INTO video_categories (video_id,category_id,position) VALUES ($1,$2,0)', [videoId, categoryId])
  await client.query('INSERT INTO video_tags (video_id,tag_id,position) VALUES ($1,$2,0)', [videoId, tagId])
  await client.query('INSERT INTO comments (id,video_id,user_id,text) VALUES ($1,$2,$3,$4)', [commentId, videoId, userId, 'Parent comment'])
  await client.query('INSERT INTO comments (id,video_id,user_id,text,parent_id) VALUES ($1,$2,$3,$4,$5)', [replyId, videoId, userId, 'Reply comment', commentId])
  await client.query('INSERT INTO comment_likes (id,comment_id,user_id) VALUES ($1,$2,$3)', [likeId, replyId, userId])
  await expectConstraintFailure('INSERT INTO comment_likes (id,comment_id,user_id) VALUES ($1,$2,$3)', [generateId(), replyId, userId])
  await client.query('INSERT INTO reports (id,user_id,video_id,reviewed_by) VALUES ($1,$2,$3,$4)', [reportId, userId, videoId, reviewerId])
  await client.query('INSERT INTO quotes (id,slug) VALUES ($1,$2)', [quoteId, `schema-${quoteId}`])
  await client.query('INSERT INTO news_reports (id,user_id,quote_id,reason,reviewed_by) VALUES ($1,$2,$3,$4,$5)', [newsReportId, userId, quoteId, 'misinformation', reviewerId])
  await expectConstraintFailure('INSERT INTO news_reports (id,user_id,quote_id,reason) VALUES ($1,$2,$3,$4)', [generateId(), userId, quoteId, 'misinformation'])
  await expectConstraintFailure('INSERT INTO news_reports (id,user_id,quote_id,reason) VALUES ($1,$2,$3,$4)', [generateId(), reviewerId, quoteId, 'unknown_reason'])
  await expectConstraintFailure("INSERT INTO news_reports (id,user_id,quote_id,reason,status) VALUES ($1,$2,$3,$4,'invalid')", [generateId(), reviewerId, quoteId, 'misattribution'])
  await expectConstraintFailure('INSERT INTO news_reports (id,user_id,quote_id,reason) VALUES ($1,$2,$3,$4)', [generateId(), reviewerId, randomUUID(), 'misattribution'])
  const appearanceUpdate = await client.query('UPDATE site_appearance_settings SET updated_by=$1 WHERE id=$2', [reviewerId, appearanceId])
  if (appearanceUpdate.rowCount === 0) await client.query('INSERT INTO site_appearance_settings (id,updated_by) VALUES ($1,$2)', [appearanceId, reviewerId])
  await expectConstraintFailure('INSERT INTO reports (id,user_id,video_id) VALUES ($1,$2,$3)', [generateId(), userId, videoId])
  const saveId = generateId()
  await client.query('INSERT INTO saves (id,user_id,video_id) VALUES ($1,$2,$3)', [saveId, userId, videoId])
  await expectConstraintFailure('INSERT INTO saves (id,user_id,video_id) VALUES ($1,$2,$3)', [generateId(), userId, videoId])
  const historyId = generateId()
  await client.query('INSERT INTO watch_history (id,user_id,video_id) VALUES ($1,$2,$3)', [historyId, userId, videoId])
  await expectConstraintFailure('INSERT INTO watch_history (id,user_id,video_id) VALUES ($1,$2,$3)', [generateId(), userId, videoId])
  const eventId = generateId()
  const stripeEventId = `evt_${eventId}`
  await client.query('INSERT INTO webhook_events (id,stripe_event_id,type) VALUES ($1,$2,$3)', [eventId, stripeEventId, 'test.event'])
  await expectConstraintFailure('INSERT INTO webhook_events (id,stripe_event_id,type) VALUES ($1,$2,$3)', [generateId(), stripeEventId, 'test.event'])
  const subscriptionId = generateId()
  await client.query('INSERT INTO subscriptions (id,user_id,stripe_customer_id,stripe_subscription_id) VALUES ($1,$2,$3,$4)', [subscriptionId, userId, `cus_${userId}`, `sub_${subscriptionId}`])
  await expectConstraintFailure('INSERT INTO subscriptions (id,user_id,stripe_customer_id,stripe_subscription_id) VALUES ($1,$2,$3,$4)', [generateId(), userId, `cus_${userId}`, `sub_${generateId()}`])
  await client.query('INSERT INTO telemetry (id,video_id,user_id,session_token,geo) VALUES ($1,$2,$3,$4,$5::jsonb)', [telemetryId, videoId, reviewerId, `session-${telemetryId}`, JSON.stringify({ country: 'US' })])
  const interactionId = generateId()
  await client.query('INSERT INTO interactions (id,user_id,video_id,interaction) VALUES ($1,$2,$3,$4)', [interactionId, userId, videoId, 'liked'])
  await expectConstraintFailure('INSERT INTO interactions (id,user_id,video_id,interaction) VALUES ($1,$2,$3,$4)', [generateId(), userId, videoId, 'disliked'])

  await expectConstraintFailure('DELETE FROM "user" WHERE id = $1', [userId])
  await client.query('DELETE FROM comments WHERE id = $1', [commentId])
  const cascadeCheck = await client.query('SELECT (SELECT count(*) FROM comments WHERE id = ANY($1::text[])) + (SELECT count(*) FROM comment_likes WHERE id = $2) AS remaining', [[commentId, replyId], likeId])
  check(Number(cascadeCheck.rows[0].remaining) === 0, 'deleting a comment cascades replies and likes')

  await client.query('DELETE FROM categories WHERE id = $1', [categoryId])
  const joinCheck = await client.query('SELECT (SELECT count(*) FROM category_tags WHERE category_id=$1) + (SELECT count(*) FROM video_categories WHERE category_id=$1) AS remaining', [categoryId])
  check(Number(joinCheck.rows[0].remaining) === 0, 'category deletion cascades dependent join rows')

  await insertVideo(thumbnailVideoId, `thumbnail-${thumbnailVideoId}`, freeUserId)
  const thumbnailCategoryId = generateId()
  await client.query('INSERT INTO categories (id,name,slug,thumbnail_video_id) VALUES ($1,$2,$3,$4)', [thumbnailCategoryId, 'Thumbnail Category', `thumbnail-category-${thumbnailCategoryId}`, thumbnailVideoId])
  await client.query('DELETE FROM videos WHERE id = $1', [thumbnailVideoId])
  const nullThumbnail = await client.query('SELECT thumbnail_video_id FROM categories WHERE id=$1', [thumbnailCategoryId])
  check(nullThumbnail.rows[0].thumbnail_video_id === null, 'thumbnail video reference is set null')

  const sessionId = generateId()
  const accountId = generateId()
  await client.query('INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,now()+interval \'1 day\',$2,now(),$3)', [sessionId, `token-${sessionId}`, freeUserId])
  await client.query('INSERT INTO account (id,"accountId","providerId","userId","updatedAt") VALUES ($1,$2,$3,$4,now())', [accountId, `account-${accountId}`, 'test', freeUserId])
  await client.query('DELETE FROM "user" WHERE id=$1', [freeUserId])
  const authCascadeCheck = await client.query('SELECT (SELECT count(*) FROM session WHERE id=$1)+(SELECT count(*) FROM account WHERE id=$2) AS remaining', [sessionId, accountId])
  check(Number(authCascadeCheck.rows[0].remaining) === 0, 'Better Auth sessions and accounts cascade with user deletion')

  await client.query('DELETE FROM "user" WHERE id=$1', [reviewerId])
  const setNullCheck = await client.query('SELECT (SELECT reviewed_by FROM reports WHERE id=$1) AS reviewer, (SELECT user_id FROM telemetry WHERE id=$2) AS telemetry_user, (SELECT updated_by FROM site_appearance_settings WHERE id=$3) AS appearance_user', [reportId, telemetryId, appearanceId])
  check(setNullCheck.rows[0].reviewer === null && setNullCheck.rows[0].telemetry_user === null, 'optional reviewer and telemetry user references are set null')
  check(setNullCheck.rows[0].appearance_user === null, 'appearance updated_by is set null when its user is deleted')

  const oldTimestamp = '2000-01-01T00:00:00.000Z'
  await client.query('UPDATE videos SET updated_at=$2 WHERE id=$1', [videoId, oldTimestamp])
  const triggerCheck = await client.query('SELECT updated_at > $2::timestamptz AS fired FROM videos WHERE id=$1', [videoId, oldTimestamp])
  check(triggerCheck.rows[0].fired === true, 'set_updated_at trigger fires')

  // Tamper a disposable copy and exercise the same checksum verifier used by db:migrate.
  const originalMigration = await readFile(path.join(migrationDir, '0001_better_auth.sql'), 'utf8')
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'VECTOR-migration-tamper-'))
  try {
    const tempFile = path.join(tempDir, '0001_better_auth.sql')
    const changed = `${originalMigration}\n-- tampered test copy\n`
    await writeFile(tempFile, changed)
    const applied = new Map([['0001_better_auth.sql', sha256(originalMigration)]])
    assert.throws(() => assertMigrationChecksums([{ filename: '0001_better_auth.sql', checksum: sha256(changed) }], applied), /checksum mismatch/)
    assertionCount += 1
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }

  await client.query('ROLLBACK')
  transactionOpen = false
  for (const table of expectedTables) {
    const identifier = `"${table.replaceAll('"', '""')}"`
    const persisted = await client.query(`SELECT count(*) AS count FROM ${identifier}`)
    check(Number(persisted.rows[0].count) === baselineCounts.get(table), `rollback leaves ${table} unchanged`)
  }
} finally {
  if (transactionOpen) await client.query('ROLLBACK')
  client.release()
  await closePool()
}

console.log(`PostgreSQL schema verification passed (${assertionCount} assertions; transaction rolled back).`)

