import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { fromNodeHeaders } from 'better-auth/node'
import app from '../app.js'
import { closePool, getPool } from '../config/pg.js'
import { getAuth } from '../config/betterAuth.js'
import { findUsersByEmails, updateUserAccess, deleteUserContent, deleteUsersByIds } from '../repositories/userRepository.js'
import { QUOTE_GUEST_COOKIE } from '../utils/quoteGuestIdentity.js'
import { setEmailTransportForTests } from '../config/mailer.js'

const api = request(app)
const marker = `quote-interactions-${randomUUID()}`
const email = `${marker}@example.invalid`
setEmailTransportForTests(async () => ({ captured: true }))
let userId
let userCookie
let publishedId
let draftId

const cookieValue = (headers, name) => {
  const values = Array.isArray(headers) ? headers : [headers]
  return values.find((value) => value.startsWith(`${name}=`))?.split(';')[0]
}

const cleanupUser = async (pool) => {
  if (!userId) return
  await pool.query('DELETE FROM admin_activities WHERE actor_user_id=$1', [userId])
  await deleteUserContent(userId)
  await deleteUsersByIds([userId])
  userId = null
}

test('news interaction API handles guest, authenticated, concurrent and existing video requests', async (t) => {
  const pool = getPool()
  try {
    await getAuth().api.signUpEmail({ body: { name: marker, email, password: 'NewsInteraction#2026' } })
    const user = (await findUsersByEmails([email]))[0]
    assert(user)
    userId = String(user.id)
    await updateUserAccess(userId, { emailVerified: true })
    const signedIn = await getAuth().api.signInEmail({ body: { email, password: 'NewsInteraction#2026' }, returnHeaders: true })
    const setCookie = signedIn?.headers?.get('set-cookie')
    assert(setCookie)
    userCookie = setCookie.split('\n')[0].split(',').find((part) => part.includes('='))?.split(';')[0]
    assert(userCookie)

    const published = await pool.query(`INSERT INTO quotes(slug,status,source_url,checked_by,published_at)
      VALUES($1,'published','https://example.invalid/source',$2,now()) RETURNING id`, [`${marker}-published`, marker])
    publishedId = String(published.rows[0].id)
    const draft = await pool.query('INSERT INTO quotes(slug,status) VALUES($1,\'draft\') RETURNING id', [`${marker}-draft`])
    draftId = String(draft.rows[0].id)

    t.after(async () => {
      await pool.query('DELETE FROM quotes WHERE id=ANY($1::uuid[])', [[publishedId, draftId].filter(Boolean)])
      await cleanupUser(pool)
      await closePool()
    })

    const stateResponse = await api.get(`/api/quotes/${publishedId}/interactions`).expect(200)
    let guestCookie = cookieValue(stateResponse.headers['set-cookie'], QUOTE_GUEST_COOKIE)
    assert(guestCookie)
    assert.equal(stateResponse.body.data.isLiked, false)

    const like = () => api.put(`/api/quotes/${publishedId}/like`).set('Cookie', guestCookie).send({ liked: true })
    const guestLiked = await like().expect(200)
    assert.equal(guestLiked.body.data.likeCount, 1)
    assert.equal(guestLiked.body.data.isLiked, true)
    assert.equal((await like().expect(200)).body.data.likeCount, 1)
    assert.equal((await api.get(`/api/quotes/${publishedId}/interactions`).set('Cookie', guestCookie).expect(200)).body.data.isLiked, true)
    await api.put(`/api/quotes/${publishedId}/like`).set('Cookie', guestCookie).send({ liked: false }).expect(400)
    assert.equal((await api.get(`/api/quotes/${publishedId}/interactions`).set('Cookie', guestCookie).expect(200)).body.data.likeCount, 1)

    const malformedState = await api.get(`/api/quotes/${publishedId}/interactions`).set('Cookie', `${QUOTE_GUEST_COOKIE}=not-a-valid-token`).expect(200)
    assert.equal(malformedState.body.data.isLiked, false)
    assert.notEqual(cookieValue(malformedState.headers['set-cookie'], QUOTE_GUEST_COOKIE), `${QUOTE_GUEST_COOKIE}=not-a-valid-token`)

    guestCookie = cookieValue((await api.get(`/api/quotes/${publishedId}/interactions`).expect(200)).headers['set-cookie'], QUOTE_GUEST_COOKIE)
    const tampered = `${guestCookie.slice(0, -1)}${guestCookie.endsWith('0') ? '1' : '0'}`
    const freshIdentity = await api.get(`/api/quotes/${publishedId}/interactions`).set('Cookie', tampered).expect(200)
    assert.equal(freshIdentity.body.data.isLiked, false)

    await api.put(`/api/quotes/${publishedId}/like`).set('Cookie', userCookie).send({ liked: true }).expect(200)
    await api.put(`/api/quotes/${publishedId}/like`).set('Cookie', userCookie).send({ liked: true }).expect(200).then((r) => assert.equal(r.body.data.likeCount, 2))
    const mergeCookie = cookieValue((await api.get(`/api/quotes/${publishedId}/interactions`).expect(200)).headers['set-cookie'], QUOTE_GUEST_COOKIE)
    await api.put(`/api/quotes/${publishedId}/like`).set('Cookie', mergeCookie).send({ liked: true }).expect(200).then((r) => assert.equal(r.body.data.likeCount, 3))
    await api.put(`/api/quotes/${publishedId}/like`).set('Cookie', `${userCookie}; ${mergeCookie}`).send({ liked: true }).expect(200).then((r) => assert.equal(r.body.data.likeCount, 2))
    const duplicateRows = await pool.query('SELECT count(*)::int AS count FROM quote_likes WHERE quote_id=$1::uuid', [publishedId])
    assert.equal(duplicateRows.rows[0].count, 2)

    await api.put(`/api/quotes/${publishedId}/like`).set('Cookie', userCookie).send({ liked: false }).expect(400)
    await api.put(`/api/quotes/${publishedId}/like`).set('Cookie', userCookie).send({ liked: true }).expect(200).then((r) => assert.equal(r.body.data.likeCount, 2))
    const concurrentGuest = cookieValue((await api.get(`/api/quotes/${publishedId}/interactions`).expect(200)).headers['set-cookie'], QUOTE_GUEST_COOKIE)
    const concurrent = await Promise.all(Array.from({ length: 8 }, () => api.put(`/api/quotes/${publishedId}/like`).set('Cookie', concurrentGuest).send({ liked: true })))
    assert(concurrent.every((response) => response.status === 200))
    const count = await pool.query('SELECT count(*)::int AS count FROM quote_likes WHERE quote_id=$1::uuid', [publishedId])
    assert.equal(count.rows[0].count, 3)

    await api.put(`/api/quotes/${publishedId}/save`).send({ saved: true }).expect(401)
    await api.put(`/api/quotes/${publishedId}/save`).set('Cookie', userCookie).send({ saved: true }).expect(200).then((r) => assert.equal(r.body.data.isSaved, true))
    await api.put(`/api/quotes/${publishedId}/save`).set('Cookie', userCookie).send({ saved: false }).expect(200).then((r) => assert.equal(r.body.data.isSaved, false))
    await api.put(`/api/quotes/${draftId}/like`).set('Cookie', guestCookie).send({ liked: true }).expect(404)
    await api.get(`/api/quotes/${randomUUID()}/interactions`).expect(404)

    const videoLibrary = await api.get('/api/video-interactions?type=liked').set('Cookie', userCookie).expect(200)
    assert.equal(videoLibrary.body.success, true)

    // Invalid bodies still pass through the route limiter but do not query the database.
    const rateResults = await Promise.all(Array.from({ length: 70 }, () =>
      api.put(`/api/quotes/${publishedId}/like`).set('Cookie', concurrentGuest).send({})
    ))
    assert(rateResults.some((response) => response.status === 429))
  } catch (error) {
    if (publishedId || draftId) await pool.query('DELETE FROM quotes WHERE id=ANY($1::uuid[])', [[publishedId, draftId].filter(Boolean)])
    await cleanupUser(pool)
    await closePool()
    throw error
  }
})
