import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, describe, it } from 'node:test'

import { createApp } from '../src/app.js'
import { openDatabase } from '../src/db.js'
import { createRelay } from '../src/relay.js'

let server
let base
let store

async function call(method, path, { body, token } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

/** Opens a relay socket, says hello, and collects what arrives. */
async function connect(role, token, cookie) {
  const socket = new WebSocket(
    `${base.replace('http', 'ws')}/relay`,
    cookie ? { headers: { cookie } } : undefined,
  )
  const inbox = []
  const waiters = []
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    inbox.push(message)
    for (const waiter of waiters.splice(0)) waiter()
  })
  const closed = new Promise((resolve) => socket.addEventListener('close', (e) => resolve(e.code)))
  await new Promise((resolve) => socket.addEventListener('open', resolve))
  socket.send(JSON.stringify({ type: 'hello', role, token }))
  const next = async (predicate) => {
    for (;;) {
      const found = inbox.find(predicate)
      if (found) return found
      await new Promise((resolve) => waiters.push(resolve))
    }
  }
  return { socket, inbox, next, closed, send: (m) => socket.send(JSON.stringify(m)) }
}

async function account(email) {
  const response = await call('POST', '/auth/register', {
    body: { email, password: 'correct horse battery' },
  })
  return response.body.token
}

before(async () => {
  store = openDatabase(':memory:')
  const relay = createRelay({ store })
  server = createServer(createApp({ store, relay }))
  server.on('upgrade', (req, socket) => relay.handleUpgrade(req, socket))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})

after(() => {
  server.closeAllConnections()
  server.close()
})

describe('relay', () => {
  it('pairs a phone with a single-use code and passes messages both ways', async () => {
    const token = await account('dev@example.com')
    const desktop = await connect('desktop', token)
    await desktop.next((m) => m.type === 'welcome')

    const pairing = await call('POST', '/relay/pairing', { token })
    assert.equal(pairing.status, 200)
    assert.match(pairing.body.url, /\/m#pair=/)

    const paired = await call('POST', '/relay/pair', { body: { code: pairing.body.code } })
    assert.equal(paired.status, 200)
    const reused = await call('POST', '/relay/pair', { body: { code: pairing.body.code } })
    assert.equal(reused.status, 401, 'a pairing code works once')

    const phone = await connect('mobile', paired.body.token)
    await phone.next((m) => m.type === 'welcome')
    await desktop.next((m) => m.type === 'presence' && m.mobiles === 1)

    phone.send({ type: 'send', chat: 'tab-1', text: 'oi' })
    const received = await desktop.next((m) => m.type === 'send')
    assert.equal(received.text, 'oi')
    assert.equal(received.from, 'mobile')

    desktop.send({ type: 'chats', chats: [{ id: 'tab-1', title: 'Hermes' }] })
    const list = await phone.next((m) => m.type === 'chats')
    assert.equal(list.chats[0].title, 'Hermes')
    desktop.socket.close()
    phone.socket.close()
  })

  it('never crosses accounts', async () => {
    const mine = await account('mine@example.com')
    const theirs = await account('theirs@example.com')
    const desktop = await connect('desktop', mine)
    await desktop.next((m) => m.type === 'welcome')
    const stranger = await connect('mobile', theirs)
    await stranger.next((m) => m.type === 'welcome')
    desktop.send({ type: 'chats', chats: [{ id: 'secret' }] })
    stranger.send({ type: 'send', chat: 'x', text: 'hello?' })
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(
      stranger.inbox.some((m) => m.type === 'chats'),
      false,
    )
    assert.equal(
      desktop.inbox.some((m) => m.type === 'send'),
      false,
    )
    desktop.socket.close()
    stranger.socket.close()
  })

  it('closes a socket that does not authenticate', async () => {
    const intruder = await connect('mobile', 'ath_not-a-real-token')
    const error = await intruder.next((m) => m.type === 'error')
    assert.equal(error.error, 'unauthorized')
    assert.equal(await intruder.closed, 4003)
  })

  it('keeps a paired phone signed in through its cookie, until it unpairs', async () => {
    const token = await account('cookie@example.com')
    const pairing = await call('POST', '/relay/pairing', { token })
    const response = await fetch(`${base}/relay/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairing.body.code }),
    })
    const setCookie = response.headers.get('set-cookie') ?? ''
    assert.match(setCookie, /athena_phone=/)
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /Max-Age=15552000/)
    const cookie = setCookie.split(';')[0]

    // The page lost its storage: no token in hello, the cookie signs it in.
    const phone = await connect('mobile', '', cookie)
    await phone.next((m) => m.type === 'welcome')
    phone.socket.close()

    const unpair = await fetch(`${base}/relay/unpair`, { method: 'POST', headers: { cookie } })
    assert.equal(unpair.status, 204)
    assert.match(unpair.headers.get('set-cookie') ?? '', /Max-Age=0/)
    const after = await connect('mobile', '', cookie)
    assert.equal((await after.next((m) => m.type === 'error')).error, 'unauthorized')
  })

  it('lets a new device in at the limit by closing the oldest one', async () => {
    const token = await account('many@example.com')
    const phones = []
    for (let i = 0; i < 6; i++) {
      const phone = await connect('mobile', token)
      await phone.next((m) => m.type === 'welcome')
      phones.push(phone)
    }
    const newest = await connect('mobile', token)
    await newest.next((m) => m.type === 'welcome')
    assert.equal((await phones[0].next((m) => m.type === 'error')).error, 'replaced')
    assert.equal(await phones[0].closed, 4008)
    for (const phone of [...phones.slice(1), newest]) phone.socket.close()
  })

  it('serves the mobile app with a strict content security policy', async () => {
    const response = await fetch(`${base}/m`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'/)
    assert.equal(response.headers.get('x-frame-options'), 'DENY')
  })
})
