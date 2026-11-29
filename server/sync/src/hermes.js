// The phone's Hermes area: Hermes runs on this server, so the phone reaches it here, with no
// desktop in between. Hermes' own API (its gateway's api_server platform) listens on a private
// address with a key that stays in this server's environment; only the accounts on the Hermes
// list get through, because a Hermes agent can run commands on the machine it lives on.

const SESSION_ID = /^[A-Za-z0-9_-]{1,96}$/
const AGENT = /^[a-z0-9][a-z0-9_-]{0,39}$/
const MESSAGE_LIMIT = 16_000

export function isHermesSession(id) {
  return typeof id === 'string' && SESSION_ID.test(id)
}

/** `default`, or a profile name Hermes accepts; anything else is refused. */
export function isHermesAgent(name) {
  return name === 'default' || (typeof name === 'string' && AGENT.test(name))
}

export function createHermes({ fetchImpl = fetch, url, key, agents = [] }) {
  const base = String(url).replace(/\/+$/, '')
  // Other profiles are served under /p/<profile>/ by a multiplexing gateway.
  const root = (agent) => (agent && agent !== 'default' ? `${base}/p/${agent}` : base)
  const headers = (extra = {}) => ({ authorization: `Bearer ${key}`, ...extra })

  async function json(agent, path, init = {}) {
    const response = await fetchImpl(`${root(agent)}${path}`, {
      ...init,
      headers: headers(init.body ? { 'content-type': 'application/json' } : {}),
    })
    if (!response.ok) throw new Error(`hermes_${response.status}`)
    return response.status === 204 ? null : response.json()
  }

  const session = (item) => ({
    id: String(item.id),
    title: typeof item.title === 'string' && item.title ? item.title : '',
    startedAt: Number(item.started_at) || 0,
    messages: Number(item.message_count) || 0,
    model: typeof item.model === 'string' ? item.model : '',
  })

  return {
    agents: () => ['default', ...agents.filter((name) => name !== 'default' && AGENT.test(name))],

    /** Conversations started from the phone, newest first. */
    async sessions(agent) {
      const body = await json(agent, '/api/sessions?limit=50')
      return (Array.isArray(body?.data) ? body.data : [])
        .filter((item) => item.source === 'api_server')
        .map(session)
        .sort((a, b) => b.startedAt - a.startedAt)
    },

    async create(agent, title) {
      const body = await json(agent, '/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ title: String(title ?? '').slice(0, 80) || 'Conversa' }),
      })
      return session(body?.session ?? {})
    },

    /** What was said, as plain user and assistant turns. */
    async messages(agent, id) {
      const body = await json(agent, `/api/sessions/${id}/messages`)
      return (Array.isArray(body?.data) ? body.data : [])
        .filter(
          (item) =>
            (item.role === 'user' || item.role === 'assistant') &&
            typeof item.content === 'string' &&
            item.content.trim(),
        )
        .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
        .map((item) => ({ role: item.role, text: item.content }))
    },

    async remove(agent, id) {
      await json(agent, `/api/sessions/${id}`, { method: 'DELETE' })
    },

    /** The live answer, as Hermes' own event stream; the caller pipes it to the phone. */
    chat(agent, id, message, signal) {
      return fetchImpl(`${root(agent)}/api/sessions/${id}/chat/stream`, {
        method: 'POST',
        headers: headers({ 'content-type': 'application/json', accept: 'text/event-stream' }),
        body: JSON.stringify({ message: String(message).slice(0, MESSAGE_LIMIT) }),
        signal,
      })
    },
  }
}
