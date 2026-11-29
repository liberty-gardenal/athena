import { createServer } from 'node:http'

import { createApp } from './app.js'
import { openDatabase } from './db.js'
import { createRelay } from './relay.js'

const port = Number(process.env.PORT ?? 8787)
const host = process.env.HOST ?? '0.0.0.0'
const store = openDatabase(process.env.DATABASE_PATH ?? '/data/athena-sync.db')

/** A comma-separated environment value as lowercase names. */
const list = (value) =>
  (value ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)

const relay = createRelay({ store })
const app = createApp({
  store,
  relay,
  config: {
    registration: process.env.REGISTRATION === 'closed' ? 'closed' : 'open',
    maxUsers: Number(process.env.MAX_USERS ?? 100),
    allowedGithubLogins: (process.env.ALLOWED_GITHUB_LOGINS ?? '')
      .split(',')
      .map((login) => login.trim().toLowerCase())
      .filter(Boolean),
    releasesRepo: process.env.RELEASES_REPO || 'liberty-gardenal/athena',
    releasesToken: process.env.RELEASES_TOKEN || null,
    updateLogins: (process.env.UPDATE_GITHUB_LOGINS ?? '')
      .split(',')
      .map((login) => login.trim().toLowerCase())
      .filter(Boolean),
    hermesUrl: process.env.HERMES_API_URL || null,
    hermesKey: process.env.HERMES_API_KEY || null,
    hermesLogins: list(process.env.HERMES_LOGINS),
    hermesAgents: list(process.env.HERMES_AGENTS),
  },
})

const server = createServer(app)
server.on('upgrade', (req, socket) => {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname
  if (path === '/relay') relay.handleUpgrade(req, socket)
  else socket.destroy()
})
server.requestTimeout = 30_000
server.headersTimeout = 15_000
server.listen(port, host, () => console.log(`[athena-sync] listening on ${host}:${port}`))

setInterval(() => store.purgeSessions(Date.now()), 6 * 60 * 60 * 1000).unref()

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close(() => {
      store.close()
      process.exit(0)
    })
  })
}
