// Password hashing, session tokens and a small fixed-window rate limiter.
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const scrypt = promisify(scryptCb)
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 }

export async function hashPassword(password) {
  const salt = randomBytes(16)
  const key = await scrypt(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem,
  })
  return [
    'scrypt',
    SCRYPT.N,
    SCRYPT.r,
    SCRYPT.p,
    salt.toString('base64'),
    key.toString('base64'),
  ].join('$')
}

export async function verifyPassword(password, stored) {
  const parts = typeof stored === 'string' ? stored.split('$') : []
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const [, n, r, p, salt, expected] = parts
  const expectedKey = Buffer.from(expected, 'base64')
  const key = await scrypt(password, Buffer.from(salt, 'base64'), expectedKey.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT.maxmem,
  })
  return key.length === expectedKey.length && timingSafeEqual(key, expectedKey)
}

/** A dummy hash so a login for an unknown email costs the same as one for a known email. */
export const DUMMY_HASH = await hashPassword(randomBytes(16).toString('hex'))

export function newSessionToken() {
  return `ath_${randomBytes(32).toString('base64url')}`
}

/** Only a hash of each session token is stored, so a copied database cannot be replayed. */
export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex')
}

export function createRateLimiter({ limit, windowMs }) {
  const hits = new Map()
  return {
    /** True when this key may proceed; false once it used up its window. */
    take(key, now = Date.now()) {
      const entry = hits.get(key)
      if (!entry || entry.resetAt <= now) {
        hits.set(key, { count: 1, resetAt: now + windowMs })
        if (hits.size > 10_000) {
          for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k)
        }
        return true
      }
      entry.count += 1
      return entry.count <= limit
    },
  }
}
