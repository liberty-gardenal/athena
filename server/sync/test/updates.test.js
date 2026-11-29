import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, describe, it } from 'node:test'

import { createApp } from '../src/app.js'
import { openDatabase } from '../src/db.js'

const API = 'https://api.github.test'
const RELEASES_TOKEN = 'server-side-token'

const profiles = {
  'gh-ana': { id: 1, login: 'Ana', name: 'Ana', avatar_url: '' },
  'gh-eve': { id: 2, login: 'eve', name: 'Eve', avatar_url: '' },
}

const release = {
  tag_name: 'v1.8.0',
  assets: [
    { id: 11, name: 'latest.json', url: `${API}/assets/11` },
    { id: 12, name: 'Athena_aarch64.app.tar.gz', url: `${API}/assets/12` },
    { id: 13, name: 'Athena_1.8.0_x64-setup.exe', url: `${API}/assets/13` },
  ],
}

const manifest = {
  version: '1.8.0',
  notes: 'notes',
  pub_date: '2026-11-13T00:00:00Z',
  platforms: {
    'darwin-aarch64': {
      signature: 'sig-mac',
      url: 'https://github.com/o/r/releases/download/v1.8.0/Athena_aarch64.app.tar.gz',
    },
    'windows-x86_64': {
      signature: 'sig-win',
      url: 'https://github.com/o/r/releases/download/v1.8.0/Athena_1.8.0_x64-setup.exe',
    },
    'linux-x86_64': { signature: 'sig-linux', url: 'https://github.com/o/r/missing.AppImage' },
  },
}

const seen = []
let releaseMissing = false

async function fakeFetch(url, init = {}) {
  const auth = init.headers?.authorization ?? ''
  if (url === `${API}/user`) {
    const profile = profiles[auth.replace('Bearer ', '')]
    return new Response(JSON.stringify(profile ?? {}), { status: profile ? 200 : 401 })
  }
  seen.push({ url, auth, accept: init.headers?.accept, redirect: init.redirect })
  if (auth !== `Bearer ${RELEASES_TOKEN}`) return new Response('', { status: 401 })
  if (url === `${API}/repos/o/r/releases/latest`) {
    return releaseMissing
      ? new Response('{}', { status: 404 })
      : new Response(JSON.stringify(release), { status: 200 })
  }
  if (url === `${API}/assets/11`) return new Response(JSON.stringify(manifest), { status: 200 })
  if (url === `${API}/assets/12`) {
    return new Response(null, {
      status: 302,
      headers: { location: 'https://objects.test/mac?sig=1' },
    })
  }
  return new Response('', { status: 404 })
}

let server
let base
let store
const tokens = {}

async function call(path, token) {
  const response = await fetch(`${base}${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    redirect: 'manual',
  })
  const text = await response.text()
  return {
    status: response.status,
    location: response.headers.get('location'),
    body: text ? JSON.parse(text) : null,
  }
}

before(async () => {
  store = openDatabase(':memory:')
  server = createServer(
    createApp({
      store,
      fetchImpl: fakeFetch,
      config: {
        githubApi: API,
        releasesRepo: 'o/r',
        releasesToken: RELEASES_TOKEN,
        updateLogins: ['ana'],
      },
    }),
  )
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
  for (const name of ['gh-ana', 'gh-eve']) {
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

describe('app updates', () => {
  it('needs a session and an account on the list', async () => {
    assert.equal((await call('/updates/latest.json')).status, 401)
    assert.deepEqual(await call('/updates/latest.json', tokens['gh-eve']), {
      status: 403,
      location: null,
      body: { error: 'updates_not_allowed' },
    })
  })

  it('serves the manifest with installers pointing back here', async () => {
    const result = await call('/updates/latest.json', tokens['gh-ana'])
    assert.equal(result.status, 200)
    assert.equal(result.body.version, '1.8.0')
    assert.deepEqual(result.body.platforms, {
      'darwin-aarch64': {
        signature: 'sig-mac',
        url: `${base.replace('http:', 'https:')}/updates/download/12`,
      },
      'windows-x86_64': {
        signature: 'sig-win',
        url: `${base.replace('http:', 'https:')}/updates/download/13`,
      },
    })
    // The server token went to GitHub, never anywhere else.
    assert.ok(seen.every((request) => request.url.startsWith(API)))
  })

  it('redirects an installer to the address GitHub issues', async () => {
    const result = await call('/updates/download/12', tokens['gh-ana'])
    assert.equal(result.status, 302)
    assert.equal(result.location, 'https://objects.test/mac?sig=1')
    assert.equal(seen.at(-1).redirect, 'manual')
    assert.equal((await call('/updates/download/999', tokens['gh-ana'])).status, 404)
    assert.equal((await call('/updates/download/12', tokens['gh-eve'])).status, 403)
  })

  it('says nothing is new when there is no release', async () => {
    releaseMissing = true
    // A fresh server, so the cached release is not used.
    const fresh = createServer(
      createApp({
        store,
        fetchImpl: fakeFetch,
        config: {
          githubApi: API,
          releasesRepo: 'o/r',
          releasesToken: RELEASES_TOKEN,
          updateLogins: ['ana'],
        },
      }),
    )
    await new Promise((resolve) => fresh.listen(0, '127.0.0.1', resolve))
    const response = await fetch(`http://127.0.0.1:${fresh.address().port}/updates/latest.json`, {
      headers: { authorization: `Bearer ${tokens['gh-ana']}` },
    })
    assert.equal(response.status, 204)
    fresh.close()
    releaseMissing = false
  })

  it('serves a public repository without a token, to every signed-in account with *', async () => {
    const publicRelease = {
      ...release,
      assets: release.assets.map((asset) => ({
        ...asset,
        browser_download_url: `https://github.test/download/${asset.name}`,
      })),
    }
    const requests = []
    const publicFetch = async (url, init = {}) => {
      const auth = init.headers?.authorization ?? ''
      if (url === `${API}/user`) return fakeFetch(url, init)
      requests.push({ url, auth })
      if (url === `${API}/repos/o/r/releases/latest`) {
        return new Response(JSON.stringify(publicRelease), { status: 200 })
      }
      if (url === 'https://github.test/download/latest.json') {
        return new Response(JSON.stringify(manifest), { status: 200 })
      }
      return new Response('', { status: 404 })
    }
    const open = createServer(
      createApp({
        store,
        fetchImpl: publicFetch,
        config: { githubApi: API, releasesRepo: 'o/r', releasesToken: null, updateLogins: ['*'] },
      }),
    )
    await new Promise((resolve) => open.listen(0, '127.0.0.1', resolve))
    const at = `http://127.0.0.1:${open.address().port}`
    const get = (path, token) =>
      fetch(`${at}${path}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        redirect: 'manual',
      })
    // Still a signed-in app only, but any account (Eve is on no list).
    assert.equal((await get('/updates/latest.json')).status, 401)
    const latest = await get('/updates/latest.json', tokens['gh-eve'])
    assert.equal(latest.status, 200)
    assert.equal((await latest.json()).version, '1.8.0')
    const download = await get('/updates/download/13', tokens['gh-eve'])
    assert.equal(download.status, 302)
    assert.equal(
      download.headers.get('location'),
      'https://github.test/download/Athena_1.8.0_x64-setup.exe',
    )
    // No token went anywhere.
    assert.ok(requests.every((request) => request.auth === ''))
    open.close()
  })
})
