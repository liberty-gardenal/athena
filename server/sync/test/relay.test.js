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
async function connect(role, token) {
  const socket = new WebSocket(`${base.replace('http', 'ws')}/relay`)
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
    assert.equal(stranger.inbox.some((m) => m.type === 'chats'), false)
    assert.equal(desktop.inbox.some((m) => m.type === 'send'), false)
    desktop.socket.close()
    stranger.socket.close()
  })

  it('closes a socket that does not authenticate', async () => {
    const intruder = await connect('mobile', 'ath_not-a-real-token')
    const error = await intruder.next((m) => m.type === 'error')
    assert.equal(error.error, 'unauthorized')
    assert.equal(await intruder.closed, 4003)
  })

  it('serves the mobile app with a strict content security policy', async () => {
    const response = await fetch(`${base}/m`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'/)
    assert.equal(response.headers.get('x-frame-options'), 'DENY')
  })
})
