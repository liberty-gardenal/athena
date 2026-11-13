import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, describe, it } from 'node:test'

import { createApp } from '../src/app.js'
import { openDatabase } from '../src/db.js'

let server
let base
let store

const githubProfiles = {
  'gh-token-ana': { id: 101, login: 'ana', name: 'Ana', avatar_url: 'https://avatars/ana' },
}

async function fakeGithub(url, init) {
  const token = init.headers.authorization.replace('Bearer ', '')
  const profile = githubProfiles[token]
  return profile
    ? new Response(JSON.stringify(profile), { status: 200 })
    : new Response('{}', { status: 401 })
}

async function call(method, path, { body, token, ip } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  if (ip) headers['x-real-ip'] = ip
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

before(async () => {
  store = openDatabase(':memory:')
  server = createServer(createApp({ store, fetchImpl: fakeGithub, config: { maxUsers: 5 } }))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})

after(() => {
  server.close()
  store.close()
})

describe('athena sync server', () => {
  it('answers health checks without a session', async () => {
    assert.deepEqual(await call('GET', '/health'), { status: 200, body: { ok: true } })
  })

  it('signs in with a GitHub token and keeps one account per GitHub user', async () => {
    const first = await call('POST', '/auth/github', { body: { access_token: 'gh-token-ana' } })
    assert.equal(first.status, 200)
    assert.match(first.body.token, /^ath_/)
    assert.deepEqual(first.body.user, {
      login: 'ana',
      name: 'Ana',
      avatarUrl: 'https://avatars/ana',
      plan: 'free',
      provider: 'github',
    })
    await call('POST', '/auth/github', { body: { access_token: 'gh-token-ana' } })
    assert.equal(store.countUsers(), 1)
  })

  it('refuses a GitHub token GitHub rejects', async () => {
    const result = await call('POST', '/auth/github', { body: { access_token: 'stolen' } })
    assert.deepEqual(result, { status: 401, body: { error: 'github_token_rejected' } })
  })

  it('registers and logs in with email and password', async () => {
    const created = await call('POST', '/auth/register', {
      body: { email: 'Bob@Example.com ', password: 'correct horse', name: 'Bob' },
    })
    assert.equal(created.status, 201)
    assert.equal(created.body.user.login, 'bob@example.com')
    assert.equal(created.body.user.provider, 'email')

    const dup = await call('POST', '/auth/register', {
      body: { email: 'bob@example.com', password: 'another one' },
    })
    assert.equal(dup.status, 409)

    const ok = await call('POST', '/auth/login', {
      body: { email: 'bob@example.com', password: 'correct horse' },
    })
    assert.equal(ok.status, 200)
    const bad = await call('POST', '/auth/login', {
      body: { email: 'bob@example.com', password: 'wrong password' },
    })
    assert.deepEqual(bad, { status: 401, body: { error: 'invalid_credentials' } })
    const unknown = await call('POST', '/auth/login', {
      body: { email: 'nobody@example.com', password: 'whatever1' },
    })
    assert.equal(unknown.status, 401)
  })

  it('rejects weak passwords and malformed emails', async () => {
    const weak = await call('POST', '/auth/register', {
      body: { email: 'c@example.com', password: 'short' },
      ip: '10.0.0.9',
    })
    assert.deepEqual(weak.body, { error: 'weak_password' })
    const email = await call('POST', '/auth/register', {
      body: { email: 'not-an-email', password: 'long enough' },
      ip: '10.0.0.9',
    })
    assert.deepEqual(email.body, { error: 'invalid_email' })
  })

  it('stores documents per user with revisions and refuses stale writes', async () => {
    const { body } = await call('POST', '/auth/github', { body: { access_token: 'gh-token-ana' } })
    const token = body.token

    assert.equal((await call('GET', '/sync/preferences', { token })).status, 404)
    const first = await call('PUT', '/sync/preferences', {
      token,
      body: { payload: { theme: 'dark' } },
    })
    assert.equal(first.body.revision, 1)
    const second = await call('PUT', '/sync/preferences', {
      token,
      body: { payload: { theme: 'light' }, baseRevision: 1 },
    })
    assert.equal(second.body.revision, 2)

    const stale = await call('PUT', '/sync/preferences', {
      token,
      body: { payload: { theme: 'nord' }, baseRevision: 1 },
    })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.revision, 2)

    const read = await call('GET', '/sync/preferences', { token })
    assert.deepEqual(read.body.payload, { theme: 'light' })
    const list = await call('GET', '/sync', { token })
    assert.deepEqual(
      list.body.documents.map((d) => [d.doc, d.revision]),
      [['preferences', 2]],
    )

    const other = await call('POST', '/auth/login', {
      body: { email: 'bob@example.com', password: 'correct horse' },
    })
    const bobsView = await call('GET', '/sync/preferences', { token: other.body.token })
    assert.equal(bobsView.status, 404)
  })

  it('refuses unknown documents, missing sessions and oversized bodies', async () => {
    const { body } = await call('POST', '/auth/github', { body: { access_token: 'gh-token-ana' } })
    assert.equal((await call('GET', '/sync/secrets', { token: body.token })).status, 404)
    assert.equal((await call('GET', '/sync/preferences')).status, 401)
    assert.equal((await call('GET', '/sync/preferences', { token: 'ath_forged' })).status, 401)
    const huge = await call('PUT', '/sync/projects', {
      token: body.token,
      body: { payload: 'x'.repeat(3 * 1024 * 1024) },
    })
    assert.equal(huge.status, 413)
  })

  it('ends a session on logout and deletes the account with its data', async () => {
    const { body } = await call('POST', '/auth/register', {
      body: { email: 'gone@example.com', password: 'goodbye123' },
      ip: '10.0.0.3',
    })
    const token = body.token
    await call('PUT', '/sync/projects', { token, body: { payload: [] } })
    assert.equal((await call('POST', '/auth/logout', { token })).status, 204)
    assert.equal((await call('GET', '/me', { token })).status, 401)

    const again = await call('POST', '/auth/login', {
      body: { email: 'gone@example.com', password: 'goodbye123' },
    })
    assert.equal((await call('DELETE', '/me', { token: again.body.token })).status, 204)
    assert.equal(store.userByEmail('gone@example.com'), undefined)
  })

  it('rate limits repeated login attempts', async () => {
    let last
    for (let i = 0; i < 12; i++) {
      last = await call('POST', '/auth/login', {
        body: { email: 'bob@example.com', password: 'nope-nope' },
        ip: '10.9.9.9',
      })
    }
    assert.equal(last.status, 429)
  })
})
