// HTTP routes for Athena sync. Plain node:http, no framework.
import { readFileSync } from 'node:fs'

import {
  createRateLimiter,
  DUMMY_HASH,
  hashPassword,
  hashToken,
  newSessionToken,
  verifyPassword,
} from './auth.js'
import { createHermes, isHermesAgent, isHermesSession } from './hermes.js'
import { PHONE_COOKIE, phoneCookie } from './relay.js'
import { createUpdates } from './updates.js'

const DAY_MS = 24 * 60 * 60 * 1000
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const DOC_RE = /^[a-z][a-z0-9-]{0,31}$/

export const DEFAULT_CONFIG = {
  /** Documents a client may store. Anything else is refused. */
  documents: ['preferences', 'projects', 'sessions'],
  maxBodyBytes: 2 * 1024 * 1024,
  sessionTtlMs: 180 * DAY_MS,
  /** `open` lets anyone create an email account; `closed` allows GitHub sign-in only. */
  registration: 'open',
  maxUsers: 100,
  githubApi: 'https://api.github.com',
  /** Private repository whose releases carry the app; null turns updates off. */
  releasesRepo: null,
  releasesToken: null,
  /** GitHub logins that get app updates. Empty: nobody. */
  updateLogins: [],
  /** Hermes on this server, for the phone: its API address and key. Null turns the area off. */
  hermesUrl: null,
  hermesKey: null,
  /** GitHub logins that may use Hermes from the phone. Empty: nobody. */
  hermesLogins: [],
  /** Other Hermes profiles to list besides the main one. */
  hermesAgents: [],
}

class HttpError extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
    this.code = code
  }
}

function send(res, status, body) {
  const data = body === undefined ? '' : JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(data)
}

async function readJson(req, maxBytes) {
  const declared = Number(req.headers['content-length'] ?? 0)
  if (declared > maxBytes) throw new HttpError(413, 'payload_too_large')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) throw new HttpError(413, 'payload_too_large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error()
    return value
  } catch {
    throw new HttpError(400, 'invalid_json')
  }
}

/** The mobile remote web app, read once at startup. */
const MOBILE_FILES = {
  '/m': ['index.html', 'text/html; charset=utf-8'],
  '/m/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/m/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/m/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/m/icon.png': ['icon.png', 'image/png'],
  '/m/jsqr.js': ['jsqr.js', 'text/javascript; charset=utf-8'],
  '/m/agents/claude.png': ['agents/claude.png', 'image/png'],
  '/m/agents/codex.png': ['agents/codex.png', 'image/png'],
  '/m/agents/antigravity.png': ['agents/antigravity.png', 'image/png'],
  '/m/agents/freebuff.png': ['agents/freebuff.png', 'image/png'],
  '/m/agents/hermes.png': ['agents/hermes.png', 'image/png'],
}
const mobileCache = new Map()
function mobileFile(name) {
  if (!mobileCache.has(name)) {
    try {
      mobileCache.set(name, readFileSync(new URL(`../web/${name}`, import.meta.url)))
    } catch {
      mobileCache.set(name, null)
    }
  }
  return mobileCache.get(name)
}

function sendFile(res, body, type) {
  res.writeHead(200, {
    'content-type': type,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    // The pairing screen scans QR codes with the camera; nothing else is allowed.
    'permissions-policy': 'camera=(self), microphone=(), geolocation=()',
    'x-frame-options': 'DENY',
    // Everything the page needs is its own files and the relay socket on this host.
    'content-security-policy':
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
      "connect-src 'self' wss: ws:; manifest-src 'self'; base-uri 'none'; form-action 'none'; " +
      "frame-ancestors 'none'",
  })
  res.end(body)
}

function publicUser(user) {
  return {
    login: user.login,
    name: user.name ?? null,
    avatarUrl: user.avatar_url ?? null,
    plan: 'free',
    provider: user.github_id ? 'github' : 'email',
  }
}

/** The address nginx saw. The server listens on loopback only, so the header is trusted. */
function clientIp(req) {
  const real = req.headers['x-real-ip']
  return typeof real === 'string' && real ? real : (req.socket.remoteAddress ?? 'unknown')
}

export function createApp({
  store,
  relay,
  fetchImpl = fetch,
  now = () => Date.now(),
  config = {},
}) {
  const cfg = { ...DEFAULT_CONFIG, ...config }
  const pairLimiter = createRateLimiter({ limit: 10, windowMs: 10 * 60 * 1000 })
  const authLimiter = createRateLimiter({ limit: 10, windowMs: 15 * 60 * 1000 })
  const registerLimiter = createRateLimiter({ limit: 5, windowMs: 60 * 60 * 1000 })
  const updates = cfg.releasesRepo
    ? createUpdates({
        fetchImpl,
        now,
        token: cfg.releasesToken,
        repo: cfg.releasesRepo,
        api: cfg.githubApi,
      })
    : null

  const hermes =
    cfg.hermesUrl && cfg.hermesKey
      ? createHermes({
          fetchImpl,
          url: cfg.hermesUrl,
          key: cfg.hermesKey,
          agents: cfg.hermesAgents,
        })
      : null

  /** Hermes runs commands on this server, so only the GitHub accounts on its list reach it. */
  function hermesAllowed(user) {
    return Boolean(
      hermes && user.github_id && cfg.hermesLogins.includes(String(user.login).toLowerCase()),
    )
  }

  /** The phone signs in with its bearer token or with the cookie set when it was paired. */
  function authenticatePhone(req) {
    if (req.headers.authorization) return authenticate(req).user
    const token = phoneCookie(req.headers.cookie)
    if (!token) throw new HttpError(401, 'unauthorized')
    const session = store.sessionByHash(hashToken(token))
    if (!session || session.expires_at < now()) throw new HttpError(401, 'unauthorized')
    const user = store.userById(session.user_id)
    if (!user) throw new HttpError(401, 'unauthorized')
    return user
  }

  async function hermesRoute(req, res, method, path, query) {
    const user = authenticatePhone(req)
    if (method === 'GET' && path === '/hermes/status') {
      return send(res, 200, { available: hermesAllowed(user) })
    }
    if (!hermesAllowed(user)) throw new HttpError(403, 'hermes_not_allowed')
    const agent = query.get('agent') || 'default'
    if (!isHermesAgent(agent) || !hermes.agents().includes(agent)) {
      throw new HttpError(404, 'not_found')
    }
    try {
      if (method === 'GET' && path === '/hermes/agents') {
        return send(res, 200, { agents: hermes.agents() })
      }
      if (method === 'GET' && path === '/hermes/sessions') {
        return send(res, 200, { sessions: await hermes.sessions(agent) })
      }
      if (method === 'POST' && path === '/hermes/sessions') {
        const body = await readJson(req, 4 * 1024)
        return send(res, 201, { session: await hermes.create(agent, body.title) })
      }
      const match = /^\/hermes\/sessions\/([^/]+)(\/messages|\/chat)?$/.exec(path)
      if (!match || !isHermesSession(match[1])) throw new HttpError(404, 'not_found')
      const [, id, tail] = match
      if (method === 'GET' && tail === '/messages') {
        return send(res, 200, { messages: await hermes.messages(agent, id) })
      }
      if (method === 'DELETE' && !tail) {
        await hermes.remove(agent, id)
        return send(res, 204)
      }
      if (method === 'POST' && tail === '/chat') {
        const body = await readJson(req, 64 * 1024)
        const message = typeof body.message === 'string' ? body.message.trim() : ''
        if (!message) throw new HttpError(400, 'empty_message')
        const abort = new AbortController()
        res.on('close', () => abort.abort())
        const upstream = await hermes.chat(agent, id, message, abort.signal)
        if (!upstream.ok || !upstream.body) throw new HttpError(502, 'hermes_unavailable')
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        })
        for await (const chunk of upstream.body) res.write(chunk)
        return res.end()
      }
      throw new HttpError(404, 'not_found')
    } catch (error) {
      if (error instanceof HttpError) throw error
      if (res.headersSent) return res.end()
      throw new HttpError(502, 'hermes_unavailable')
    }
  }

  /** Updates go to the GitHub accounts on the list, or to every signed-in account with `*`. */
  function allowUpdates(user) {
    if (!updates) throw new HttpError(503, 'updates_unavailable')
    if (cfg.updateLogins.includes('*')) return
    if (!user.github_id || !cfg.updateLogins.includes(String(user.login).toLowerCase())) {
      throw new HttpError(403, 'updates_not_allowed')
    }
  }

  function origin(req) {
    const host = typeof req.headers.host === 'string' ? req.headers.host : 'localhost'
    const scheme = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https'
    return `${scheme}://${host}`
  }

  function issueSession(user) {
    const token = newSessionToken()
    store.createSession(hashToken(token), user.id, now(), cfg.sessionTtlMs)
    return { token, user: publicUser(user) }
  }

  function authenticate(req) {
    const header = req.headers.authorization ?? ''
    const match = /^Bearer\s+(\S+)$/.exec(header)
    if (!match) throw new HttpError(401, 'unauthorized')
    const hash = hashToken(match[1])
    const session = store.sessionByHash(hash)
    if (!session || session.expires_at < now()) throw new HttpError(401, 'unauthorized')
    const user = store.userById(session.user_id)
    if (!user) throw new HttpError(401, 'unauthorized')
    store.touchSession(hash, now())
    return { user, hash }
  }

  function guardUserLimit() {
    if (store.countUsers() >= cfg.maxUsers) throw new HttpError(403, 'user_limit_reached')
  }

  async function githubLogin(req) {
    const body = await readJson(req, 16 * 1024)
    const accessToken = typeof body.access_token === 'string' ? body.access_token : ''
    if (!accessToken) throw new HttpError(400, 'missing_access_token')
    if (!authLimiter.take(`gh:${clientIp(req)}`)) throw new HttpError(429, 'too_many_attempts')
    const response = await fetchImpl(`${cfg.githubApi}/user`, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'athena-sync',
      },
    })
    if (response.status === 401) throw new HttpError(401, 'github_token_rejected')
    if (!response.ok) throw new HttpError(502, 'github_unavailable')
    const profile = await response.json()
    if (typeof profile?.id !== 'number' || typeof profile?.login !== 'string') {
      throw new HttpError(502, 'github_unavailable')
    }
    if (
      cfg.allowedGithubLogins?.length &&
      !cfg.allowedGithubLogins.includes(profile.login.toLowerCase())
    ) {
      throw new HttpError(403, 'account_not_allowed')
    }
    const user = store.upsertGithubUser(
      {
        id: profile.id,
        login: profile.login,
        name: typeof profile.name === 'string' ? profile.name : null,
        avatarUrl: typeof profile.avatar_url === 'string' ? profile.avatar_url : null,
      },
      now(),
    )
    return issueSession(user)
  }

  async function register(req) {
    if (cfg.registration !== 'open') throw new HttpError(403, 'registration_closed')
    if (!registerLimiter.take(`reg:${clientIp(req)}`)) throw new HttpError(429, 'too_many_attempts')
    const body = await readJson(req, 16 * 1024)
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
    const password = typeof body.password === 'string' ? body.password : ''
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : ''
    if (!EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, 'invalid_email')
    if (password.length < 8 || password.length > 200) throw new HttpError(400, 'weak_password')
    if (store.userByEmail(email)) throw new HttpError(409, 'email_taken')
    guardUserLimit()
    const user = store.createEmailUser(email, await hashPassword(password), name || null, now())
    return issueSession(user)
  }

  async function login(req) {
    const body = await readJson(req, 16 * 1024)
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
    const password = typeof body.password === 'string' ? body.password : ''
    if (!authLimiter.take(`login:${clientIp(req)}:${email}`)) {
      throw new HttpError(429, 'too_many_attempts')
    }
    const user = email ? store.userByEmail(email) : undefined
    const ok = await verifyPassword(password, user?.password_hash ?? DUMMY_HASH)
    if (!user || !user.password_hash || !ok) throw new HttpError(401, 'invalid_credentials')
    return issueSession(user)
  }

  function docName(raw) {
    if (!DOC_RE.test(raw) || !cfg.documents.includes(raw))
      throw new HttpError(404, 'unknown_document')
    return raw
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.replace(/\/+$/, '') || '/'
    const method = req.method ?? 'GET'

    if (method === 'GET' && path === '/health') return send(res, 200, { ok: true })
    if (method === 'GET' && path === '/') {
      return send(res, 200, {
        service: 'athena-sync',
        registration: cfg.registration,
        documents: cfg.documents,
      })
    }
    if (method === 'GET' && MOBILE_FILES[path]) {
      const [name, type] = MOBILE_FILES[path]
      const body = mobileFile(name)
      if (!body) throw new HttpError(404, 'not_found')
      return sendFile(res, body, type)
    }
    // The phone trades the single-use code from the desktop's QR for its own session.
    if (method === 'POST' && path === '/relay/pair' && relay) {
      if (!pairLimiter.take(`pair:${clientIp(req)}`)) throw new HttpError(429, 'too_many_attempts')
      const body = await readJson(req, 4 * 1024)
      const userId = relay.redeemPairing(body.code)
      const user = userId ? store.userById(userId) : undefined
      if (!user) throw new HttpError(401, 'pairing_expired')
      const session = issueSession(user)
      // Server-set and HttpOnly: Safari keeps it for its whole lifetime, unlike page storage,
      // which it clears after days without a visit.
      res.setHeader(
        'set-cookie',
        `${PHONE_COOKIE}=${encodeURIComponent(session.token)}; Path=/; Max-Age=${Math.floor(
          cfg.sessionTtlMs / 1000,
        )}; HttpOnly; Secure; SameSite=Strict`,
      )
      return send(res, 200, session)
    }
    // "Disconnect this phone": ends the phone's session and drops its cookie.
    if (method === 'POST' && path === '/relay/unpair') {
      const token = phoneCookie(req.headers.cookie)
      if (token) store.deleteSession(hashToken(token))
      res.setHeader(
        'set-cookie',
        `${PHONE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`,
      )
      return send(res, 204)
    }
    if (method === 'POST' && path === '/auth/github') return send(res, 200, await githubLogin(req))
    if (method === 'POST' && path === '/auth/register') return send(res, 201, await register(req))
    if (method === 'POST' && path === '/auth/login') return send(res, 200, await login(req))

    if (path.startsWith('/hermes/')) {
      return hermesRoute(req, res, method, path, url.searchParams)
    }

    const { user, hash } = authenticate(req)

    if (method === 'POST' && path === '/auth/logout') {
      store.deleteSession(hash)
      return send(res, 204)
    }
    if (method === 'GET' && path === '/me') return send(res, 200, { user: publicUser(user) })
    if (method === 'GET' && path === '/updates/latest.json') {
      allowUpdates(user)
      const manifest = await updates.manifest(origin(req))
      // 204 is how the Tauri updater hears "nothing new".
      if (!manifest) return send(res, 204)
      return send(res, 200, manifest)
    }
    const download = /^\/updates\/download\/(\d+)$/.exec(path)
    if (method === 'GET' && download) {
      allowUpdates(user)
      const location = await updates.downloadUrl(download[1])
      if (!location) throw new HttpError(404, 'not_found')
      res.writeHead(302, { location, 'cache-control': 'no-store' })
      return res.end()
    }
    if (method === 'POST' && path === '/relay/pairing' && relay) {
      const { code, expiresAt } = relay.createPairing(user.id)
      const host = typeof req.headers.host === 'string' ? req.headers.host : 'localhost'
      const scheme = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https'
      return send(res, 200, { code, expiresAt, url: `${scheme}://${host}/m#pair=${code}` })
    }
    if (method === 'DELETE' && path === '/me') {
      store.deleteUser(user.id)
      return send(res, 204)
    }
    if (method === 'GET' && path === '/sync') {
      return send(res, 200, {
        documents: store.listDocs(user.id).map((d) => ({
          doc: d.doc,
          revision: d.revision,
          updatedAt: d.updated_at,
        })),
      })
    }
    const docMatch = /^\/sync\/([^/]+)$/.exec(path)
    if (docMatch) {
      const doc = docName(docMatch[1])
      if (method === 'GET') {
        const row = store.getDoc(user.id, doc)
        if (!row) return send(res, 404, { error: 'no_remote' })
        return send(res, 200, {
          payload: JSON.parse(row.payload),
          revision: row.revision,
          updatedAt: row.updated_at,
        })
      }
      if (method === 'PUT') {
        const body = await readJson(req, cfg.maxBodyBytes)
        if (!('payload' in body)) throw new HttpError(400, 'missing_payload')
        const current = store.getDoc(user.id, doc)
        // A client that read revision N may only write over N; anything newer came from another
        // device and must be pulled first.
        if (
          typeof body.baseRevision === 'number' &&
          current &&
          current.revision !== body.baseRevision
        ) {
          return send(res, 409, {
            error: 'revision_conflict',
            revision: current.revision,
            updatedAt: current.updated_at,
          })
        }
        const row = store.putDoc(user.id, doc, JSON.stringify(body.payload), now())
        return send(res, 200, { revision: row.revision, updatedAt: row.updated_at })
      }
    }
    throw new HttpError(404, 'not_found')
  }

  return async function requestListener(req, res) {
    try {
      await handle(req, res)
    } catch (error) {
      if (error instanceof HttpError) return send(res, error.status, { error: error.code })
      console.error('[athena-sync]', error)
      if (!res.headersSent) send(res, 500, { error: 'internal' })
    }
  }
}
