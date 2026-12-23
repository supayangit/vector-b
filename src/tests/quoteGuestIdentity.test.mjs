import test from 'node:test'
import assert from 'node:assert/strict'
import { QUOTE_GUEST_COOKIE, createQuoteGuestId, issueQuoteGuestCookie, readQuoteGuestId } from '../utils/quoteGuestIdentity.js'

test('guest identity cookie is signed and resolves to the issued UUID', () => {
  let issued
  const response = { cookie: (name, value, options) => { issued = { name, value, options } } }
  const id = createQuoteGuestId()

  issueQuoteGuestCookie(response, id)

  assert.equal(issued.name, QUOTE_GUEST_COOKIE)
  assert.equal(issued.options.httpOnly, true)
  assert.equal(issued.options.path, '/')
  assert.equal(readQuoteGuestId({ cookies: { [QUOTE_GUEST_COOKIE]: issued.value } }), id)
})

test('guest identity rejects altered, malformed and unsigned cookies', () => {
  const response = { cookie: (_name, value) => { response.value = value } }
  issueQuoteGuestCookie(response)
  const [id, signature] = response.value.split('.')
  const altered = `${id.slice(0, -1)}${id.endsWith('0') ? '1' : '0'}.${signature}`

  assert.equal(readQuoteGuestId({ cookies: { [QUOTE_GUEST_COOKIE]: altered } }), null)
  assert.equal(readQuoteGuestId({ cookies: { [QUOTE_GUEST_COOKIE]: 'not-a-uuid.signature' } }), null)
  assert.equal(readQuoteGuestId({ cookies: { [QUOTE_GUEST_COOKIE]: id } }), null)
})
