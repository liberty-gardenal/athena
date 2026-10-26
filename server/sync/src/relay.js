// The remote relay: Athena on the desktop and the mobile web app connect here over WebSocket and
// the relay passes their messages along, only ever between devices of the same account. The desktop
// connects out, so nothing on it is reachable from the internet.
import { randomBytes } from 'node:crypto'

import { createRateLimiter, hashToken } from './auth.js'
import { acceptWebSocket } from './ws.js'

const HELLO_TIMEOUT_MS = 10_000
const PING_MS = 25_000
const PAIRING_TTL_MS = 2 * 60 * 1000
const MAX_DEVICES_PER_ROLE = 6
/** Cookie the pairing response sets on the phone; HttpOnly, so page scripts never see it. */
export const PHONE_COOKIE = 'athena_phone'

/** The phone session token from a Cookie header, if any. */
export function phoneCookie(header) {
  if (typeof header !== 'string') return ''
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=')
    if (name === PHONE_COOKIE) return decodeURIComponent(rest.join('='))
  }
  return ''
}

export function createRelay({ store, now = () => Date.now() }) {
  /** userId -> { desktop: Set, mobile: Set } */
  const rooms = new Map()
  /** sha256(code) -> { userId, expiresAt } */
  const pairings = new Map()
  const messageLimiter = createRateLimiter({ limit: 120, windowMs: 10_000 })
  let nextDevice = 1

  function room(userId) {
    let entry = rooms.get(userId)
    if (!entry) {
      entry = { desktop: new Set(), mobile: new Set() }
      rooms.set(userId, entry)
    }
    return entry
  }

  function userForToken(token) {
    if (typeof token !== 'string' || !token) return null
    const hash = hashToken(token)
    const session = store.sessionByHash(hash)
    if (!session || session.expires_at < now()) return null
    store.touchSession(hash, now())
    return store.userById(session.user_id) ?? null
  }

  function presence(entry) {
    const message = JSON.stringify({
      type: 'presence',
      desktops: entry.desktop.size,
      mobiles: entry.mobile.size,
    })
    for (const peer of [...entry.desktop, ...entry.mobile]) peer.conn.send(message)
  }

  /** A single-use code the desktop shows as a QR; the phone trades it for its own session. */
  function createPairing(userId) {
    const code = randomBytes(18).toString('base64url')
    const expiresAt = now() + PAIRING_TTL_MS
    pairings.set(hashToken(code), { userId, expiresAt })
    for (const [key, value] of pairings) if (value.expiresAt < now()) pairings.delete(key)
    return { code, expiresAt }
  }

  function redeemPairing(code) {
    if (typeof code !== 'string' || !code) return null
    const key = hashToken(code)
    const entry = pairings.get(key)
    pairings.delete(key)
    if (!entry || entry.expiresAt < now()) return null
    return entry.userId
  }

  function handleUpgrade(req, socket) {
    const conn = acceptWebSocket(req, socket)
    if (!conn) return
    // A paired phone also carries its session in a cookie, which outlives the page's storage.
    const cookieToken = phoneCookie(req.headers.cookie)
    let peer = null
    const helloTimer = setTimeout(() => {
      if (!peer) conn.close(4001)
    }, HELLO_TIMEOUT_MS)
    const pinger = setInterval(() => {
      // A phone that slept or changed networks never closes its socket; without a pong in two
      // rounds it is gone, and it must not keep holding one of the account's device slots.
      if (Date.now() - conn.lastSeen > 2 * PING_MS + 5_000) return conn.close(4009)
      conn.ping()
    }, PING_MS)

    conn.on('close', () => {
      clearTimeout(helloTimer)
      clearInterval(pinger)
      if (!peer) return
      const entry = rooms.get(peer.userId)
      if (!entry) return
      entry[peer.role].delete(peer)
      if (!entry.desktop.size && !entry.mobile.size) rooms.delete(peer.userId)
      else presence(entry)
    })

    conn.on('message', (text) => {
      let message
      try {
        message = JSON.parse(text)
      } catch {
        return conn.close(1007)
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) return conn.close(1007)

      if (!peer) {
        if (message.type !== 'hello' || !['desktop', 'mobile'].includes(message.role)) {
          return conn.close(4001)
        }
        const user = userForToken(message.token || cookieToken)
        if (!user) {
          conn.send(JSON.stringify({ type: 'error', error: 'unauthorized' }))
          return conn.close(4003)
        }
        const entry = room(user.id)
        // At the limit, the device connecting now wins: the oldest one is usually a tab or an
        // app the person already closed.
        if (entry[message.role].size >= MAX_DEVICES_PER_ROLE) {
          const oldest = [...entry[message.role]].sort((a, b) => a.device - b.device)[0]
          entry[message.role].delete(oldest)
          oldest.conn.send(JSON.stringify({ type: 'error', error: 'replaced' }))
          oldest.conn.close(4008)
        }
        clearTimeout(helloTimer)
        peer = {
          conn,
          userId: user.id,
          role: message.role,
          device: nextDevice++,
          name: typeof message.name === 'string' ? message.name.slice(0, 60) : '',
        }
        entry[peer.role].add(peer)
        conn.send(JSON.stringify({ type: 'welcome', role: peer.role, device: peer.device }))
        presence(entry)
        return
      }

      if (!messageLimiter.take(`${peer.userId}:${peer.device}`)) {
        conn.send(JSON.stringify({ type: 'error', error: 'rate_limited' }))
        return
      }
      const entry = rooms.get(peer.userId)
      if (!entry) return
      // Desktop messages go to the phones (one, when addressed); phone messages go to the desktops.
      // The relay stamps who sent it; nothing reaches another account.
      const envelope = JSON.stringify({ ...message, from: peer.role, device: peer.device })
      if (peer.role === 'mobile') {
        for (const target of entry.desktop) target.conn.send(envelope)
      } else {
        for (const target of entry.mobile) {
          if (typeof message.to !== 'number' || message.to === target.device) {
            target.conn.send(envelope)
          }
        }
      }
    })
  }

  return { handleUpgrade, createPairing, redeemPairing, rooms }
}
