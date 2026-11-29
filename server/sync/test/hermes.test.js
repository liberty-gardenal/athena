import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, describe, it } from 'node:test'

import { createApp } from '../src/app.js'
import { openDatabase } from '../src/db.js'

const API = 'https://api.github.test'
const HERMES = 'http://hermes.test:8642'
const KEY = 'hermes-key-kept-on-the-server'
const profiles = {
  'gh-owner': { id: 1, login: 'Owner', name: 'Owner', avatar_url: '' },
  'gh-eve': { id: 2, login: 'eve', name: 'Eve', avatar_url: '' },
}
const seen = []

async function fakeFetch(url, init = {}) {
  const auth = init.headers?.authorization ?? ''
  if (url === `${API}/user`) {
    const profile = profiles[auth.replace('Bearer ', '')]
    return new Response(JSON.stringify(profile ?? {}), { status: profile ? 200 : 401 })
  }
  seen.push({ url, auth, method: init.method ?? 'GET', body: init.body })
  if (auth !== `Bearer ${KEY}`) return new Response('', { status: 401 })
  if (url === `${HERMES}/api/sessions?limit=50`) {
    return Response.json({
      data: [
        { id: 'tui-1', source: 'tui', started_at: 5 },
        { id: 'api_1', source: 'api_server', title: 'Dentistas', started_at: 9, message_count: 4 },
      ],
    })
  }
  if (url === `${HERMES}/p/pesquisa/api/sessions?limit=50`) return Response.json({ data: [] })
  if (url === `${HERMES}/api/sessions/api_1/messages`) {
    return Response.json({
      data: [
        { role: 'session_meta', content: null, timestamp: 1 },
        { role: 'assistant', content: 'Achei 12.', timestamp: 3 },
        { role: 'user', content: 'Procure dentistas', timestamp: 2 },
      ],
    })
  }
  if (url === `${HERMES}/api/sessions/api_1/chat/stream`) {
    return new Response('event: assistant.completed\ndata: {"content":"ok"}\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }
  return new Response('', { status: 404 })
}

let server
let base
let store
const tokens = {}
const call = (path, token, init = {}) =>
  fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
  })

before(async () => {
  store = openDatabase(':memory:')
  server = createServer(
    createApp({
      store,
      fetchImpl: fakeFetch,
      config: {
        githubApi: API,
        hermesUrl: HERMES,
        hermesKey: KEY,
        hermesLogins: ['owner'],
        hermesAgents: ['pesquisa'],
      },
    }),
  )
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
  for (const name of ['gh-owner', 'gh-eve']) {
    const response = await fetch(`${base}/auth/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ access_token: name }),
    })
    tokens[name] = (await response.json()).token
  }
})

after(() => {
  server.close()
  store.close()
})

describe('Hermes for the phone', () => {
  it('is closed to everyone but the accounts on its list', async () => {
    assert.equal((await call('/hermes/status')).status, 401)
    assert.deepEqual(await (await call('/hermes/status', tokens['gh-eve'])).json(), {
      available: false,
    })
    assert.equal((await call('/hermes/sessions', tokens['gh-eve'])).status, 403)
    const sent = await call('/hermes/sessions/api_1/chat', tokens['gh-eve'], {
      method: 'POST',
      body: JSON.stringify({ message: 'rm -rf /' }),
    })
    assert.equal(sent.status, 403)
    // Nothing of a refused account ever reached Hermes.
    assert.equal(seen.length, 0)
  })

  it('lists the agents and the phone conversations of one', async () => {
    assert.deepEqual(await (await call('/hermes/status', tokens['gh-owner'])).json(), {
      available: true,
    })
    assert.deepEqual(await (await call('/hermes/agents', tokens['gh-owner'])).json(), {
      agents: ['default', 'pesquisa'],
    })
    const { sessions } = await (await call('/hermes/sessions', tokens['gh-owner'])).json()
    assert.deepEqual(sessions, [
      { id: 'api_1', title: 'Dentistas', startedAt: 9, messages: 4, model: '' },
    ])
    const other = await call('/hermes/sessions?agent=pesquisa', tokens['gh-owner'])
    assert.deepEqual(await other.json(), { sessions: [] })
    assert.equal((await call('/hermes/sessions?agent=..%2Fx', tokens['gh-owner'])).status, 404)
    assert.equal((await call('/hermes/sessions?agent=unknown', tokens['gh-owner'])).status, 404)
  })

  it('reads a conversation in order and streams an answer', async () => {
    const read = await call('/hermes/sessions/api_1/messages', tokens['gh-owner'])
    assert.deepEqual(await read.json(), {
      messages: [
        { role: 'user', text: 'Procure dentistas' },
        { role: 'assistant', text: 'Achei 12.' },
      ],
    })
    const sent = await call('/hermes/sessions/api_1/chat', tokens['gh-owner'], {
      method: 'POST',
      body: JSON.stringify({ message: 'oi' }),
    })
    assert.equal(sent.status, 200)
    assert.match(sent.headers.get('content-type'), /text\/event-stream/)
    assert.match(await sent.text(), /assistant\.completed/)
    assert.equal(JSON.parse(seen.at(-1).body).message, 'oi')
    // The key went to Hermes only, and a bad session id never left this server.
    assert.ok(seen.every((request) => request.url.startsWith(HERMES)))
    assert.equal((await call('/hermes/sessions/a..b/messages', tokens['gh-owner'])).status, 404)
  })
})
