// Athena remote: the phone side of the relay. It lists the chats open in Athena on the desktop,
// shows one live, sends messages, answers permission prompts and stops a running turn. Nothing is
// stored here but this phone's own session token (plus an HttpOnly cookie the server sets on
// pairing, which keeps the phone signed in after the browser clears page storage).
'use strict'

const TOKEN_KEY = 'athena.remote.token'
const app = document.getElementById('app')

const state = {
  token: null,
  /** Signed in through the pairing cookie, with no token in page storage. */
  viaCookie: false,
  /** Another device took this one's place; it waits to be shown again before reconnecting. */
  replaced: false,
  socket: null,
  connected: false,
  desktopOnline: false,
  chats: [],
  open: null, // the chat being shown: { id, title, agent, busy, items, pending }
  error: '',
  retry: 0,
  /** Project pictures from the desktop, by project id (small data URLs). */
  icons: {},
  scanner: null, // { stream, hint } while the camera is open
}

// ---- storage (a private window can refuse it) ----

function loadToken() {
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

function saveToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch {
    // Without storage the phone pairs again next time.
  }
}

// ---- rendering helpers ----

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue
    if (key === 'class') node.className = value
    else if (key === 'text') node.textContent = value
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value)
    else node.setAttribute(key, value === true ? '' : String(value))
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

/** A small, safe Markdown subset: everything is escaped first, then a few marks become tags. */
function markdown(text) {
  const blocks = []
  let html = escapeHtml(text).replace(/```[a-z0-9]*\n?([\s\S]*?)```/gi, (_, code) => {
    blocks.push(`<pre><code>${code.replace(/\n$/, '')}</code></pre>`)
    return `\u0000${blocks.length - 1}\u0000`
  })
  html = html
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
  const out = []
  let list = null
  for (const line of html.split('\n')) {
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line)
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line)
    const item = bullet ?? numbered
    const kind = bullet ? 'ul' : numbered ? 'ol' : null
    if (item) {
      if (list !== kind) {
        if (list) out.push(`</${list}>`)
        out.push(`<${kind}>`)
        list = kind
      }
      out.push(`<li>${item[1]}</li>`)
      continue
    }
    if (list) {
      out.push(`</${list}>`)
      list = null
    }
    const heading = /^#{1,4}\s+(.*)$/.exec(line)
    if (heading) out.push(`<p><strong>${heading[1]}</strong></p>`)
    else if (line.trim()) out.push(`<p>${line}</p>`)
  }
  if (list) out.push(`</${list}>`)
  return out.join('').replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[Number(i)])
}

function markdownNode(text) {
  const node = el('div')
  node.innerHTML = markdown(text)
  return node
}

const AGENT_LETTER = { claude: 'C', hermes: 'H', grok: 'G', antigravity: 'A', kimi: 'K', codex: 'X' }
/** Agents with a logo picture; the others get their letter. */
const AGENT_BADGES = new Set(['claude', 'codex', 'antigravity', 'freebuff', 'hermes'])

function agentBadge(agent) {
  return AGENT_BADGES.has(agent)
    ? el('img', { class: 'badge', src: `/m/agents/${agent}.png`, alt: '' })
    : el('span', { class: 'badge badge-letter', text: AGENT_LETTER[agent] ?? '•' })
}

/** The project's picture with a small badge of the agent; the Hermes assistant is her portrait. */
function avatar(chat) {
  if (chat.assistant) {
    return el('span', { class: 'avatar avatar-photo' }, [el('img', { src: '/m/agents/hermes.png', alt: '' })])
  }
  const icon = chat.projectId ? state.icons[chat.projectId] : null
  const face = icon
    ? el('img', { src: icon, alt: '' })
    : el('span', { class: 'initial', text: (chat.project || chat.title || '?').trim().charAt(0).toUpperCase() })
  return el('span', { class: icon ? 'avatar avatar-photo' : 'avatar', 'data-agent': chat.agent }, [face, agentBadge(chat.agent)])
}

function header({ title, sub, back }) {
  return el('header', { class: 'bar' }, [
    back
      ? el('button', { class: 'back', 'aria-label': 'Voltar', onclick: back, text: '‹' })
      : el('img', { src: '/m/icon.png', alt: '' }),
    el('div', { class: 'title' }, [title, sub ? el('span', { class: 'sub', text: sub }) : null]),
    el('span', {
      class: 'status-dot',
      'data-on': String(state.connected && state.desktopOnline),
      title: state.desktopOnline ? 'Athena conectado' : 'Athena offline',
    }),
  ])
}

// ---- screens ----

function renderPair() {
  const paste = el('input', {
    class: 'paste',
    type: 'url',
    placeholder: 'Ou cole aqui o link do QR code',
    autocomplete: 'off',
    onkeydown: (event) => {
      if (event.key === 'Enter') handleScanned(paste.value)
    },
  })
  app.replaceChildren(
    el('div', { class: 'center' }, [
      el('img', { src: '/m/icon.png', alt: '' }),
      el('h1', { text: 'Athena remoto' }),
      el('p', {
        text:
          state.error ||
          'No Athena do computador, abra Preferências → Controle remoto → Remoto pela nuvem → Mostrar QR code, e escaneie aqui.',
      }),
      el('button', { class: 'primary-button', onclick: () => void startScanner(), text: 'Escanear QR code' }),
      paste,
    ]),
  )
}

// ---- in-page QR scanner (camera + jsQR), so a home-screen app can pair again without leaving ----

function renderScanner() {
  const video = el('video', { class: 'scan-video', playsinline: true, muted: true, autoplay: true })
  app.replaceChildren(
    header({ title: 'Escanear QR code', back: () => stopScanner(true) }),
    el('div', { class: 'scan' }, [
      video,
      el('div', { class: 'scan-frame' }),
      el('p', { class: 'scan-hint', text: state.scanner?.hint || 'Aponte para o QR code que o Athena mostra.' }),
    ]),
  )
  return video
}

async function startScanner() {
  if (!navigator.mediaDevices?.getUserMedia || typeof window.jsQR !== 'function') {
    state.error = 'Este navegador não deixa usar a câmera aqui. Use a câmera do celular ou cole o link.'
    return renderPair()
  }
  let stream
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
  } catch {
    state.error = 'Sem acesso à câmera. Libere a câmera para este site, ou cole o link do QR code.'
    return renderPair()
  }
  state.scanner = { stream, hint: '' }
  const video = renderScanner()
  video.srcObject = stream
  await video.play().catch(() => undefined)
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { willReadFrequently: true })
  const tick = () => {
    if (!state.scanner) return
    if (video.readyState >= 2 && video.videoWidth) {
      const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight))
      canvas.width = Math.round(video.videoWidth * scale)
      canvas.height = Math.round(video.videoHeight * scale)
      context.drawImage(video, 0, 0, canvas.width, canvas.height)
      const frame = context.getImageData(0, 0, canvas.width, canvas.height)
      const found = window.jsQR(frame.data, frame.width, frame.height, { inversionAttempts: 'attemptBoth' })
      // A code from elsewhere only updates the hint; scanning goes on.
      if (found?.data && handleScanned(found.data)) return
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

function stopScanner(showPair) {
  state.scanner?.stream.getTracks().forEach((track) => track.stop())
  state.scanner = null
  if (showPair) render()
}

/** True when the text was an Athena pairing link and pairing started. */
function handleScanned(text) {
  const match = /[#&?]pair=([A-Za-z0-9_-]+)/.exec(String(text))
  if (!match) {
    if (state.scanner) {
      state.scanner.hint = 'Esse QR code não é do Athena. Use o que aparece em Remoto pela nuvem.'
      const hint = document.querySelector('.scan-hint')
      if (hint) hint.textContent = state.scanner.hint
    } else {
      state.error = 'Esse link não é de pareamento do Athena.'
      renderPair()
    }
    return false
  }
  stopScanner(false)
  void pairWithCode(match[1]).then(() => {
    render()
    if (state.token && !state.socket) connect()
  })
  return true
}

function renderList() {
  const children = [header({ title: 'Seus chats', sub: state.desktopOnline ? 'Athena conectado' : '' })]
  if (!state.desktopOnline) {
    children.push(el('div', { class: 'banner', text: 'O Athena do computador está offline. Abra o app para continuar.' }))
  }
  const list = el('div', { class: 'chats' })
  if (!state.chats.length) {
    list.append(
      el('div', { class: 'center' }, [
        el('p', {
          text: state.desktopOnline
            ? 'Nenhum chat aberto no Athena. Abra um chat lá (Claude, Hermes…) e ele aparece aqui.'
            : 'Esperando o Athena do computador.',
        }),
      ]),
    )
  }
  for (const chat of state.chats) {
    list.append(
      el('button', { class: 'chat-row', onclick: () => openChat(chat.id) }, [
        avatar(chat),
        el('div', { class: 'chat-meta' }, [
          el('strong', { text: chat.title }),
          el('span', { text: [chat.project, chat.preview].filter(Boolean).join(' · ') }),
        ]),
        chat.pending
          ? el('span', { class: 'pill', 'data-kind': 'ask', text: 'Aprovar' })
          : chat.busy
            ? el('span', { class: 'pill', 'data-kind': 'busy', text: 'Trabalhando' })
            : null,
      ]),
    )
  }
  list.append(
    el('button', {
      class: 'link-button forget',
      onclick: () => {
        saveToken(null)
        state.token = null
        state.viaCookie = false
        void fetch('/relay/unpair', { method: 'POST' }).catch(() => undefined)
        state.socket?.close()
        state.error = 'Este celular saiu. Escaneie um QR code novo para conectar de novo.'
        render()
      },
      text: 'Desconectar este celular',
    }),
  )
  children.push(el('div', { class: 'scroll' }, [list]))
  app.replaceChildren(...children)
}

function renderItem(item) {
  if (item.kind === 'user') return el('div', { class: 'msg-user', text: item.text })
  if (item.kind === 'notice') return el('div', { class: 'notice', 'data-tone': item.tone, text: item.text })
  if (item.kind === 'assistant') {
    return el(
      'div',
      { class: 'msg-assistant' },
      (item.blocks ?? []).map((block) => {
        if (block.type === 'text') return markdownNode(block.text)
        if (block.type === 'thinking') return el('div', { class: 'thinking', text: 'Pensando…' })
        return el('div', { class: 'tool', 'data-state': block.state }, [
          el('b', { text: block.name }),
          block.summary ? el('span', { text: block.summary }) : null,
        ])
      }),
    )
  }
  return null
}

function renderAsk(chat, ask) {
  const answer = (decision) => {
    send({ type: 'permission', chat: chat.id, requestId: ask.requestId, decision })
    chat.pending = chat.pending.filter((p) => p.requestId !== ask.requestId)
    renderChat()
  }
  return el('div', { class: 'ask' }, [
    el('div', {}, [el('strong', { text: ask.title || `${ask.toolName} quer rodar` })]),
    ask.detail ? el('pre', { text: ask.detail }) : null,
    el('div', { class: 'ask-actions' }, [
      el('button', { class: 'allow', onclick: () => answer('allow'), text: 'Permitir' }),
      el('button', { onclick: () => answer('always'), text: 'Sempre' }),
      el('button', { class: 'deny', onclick: () => answer('deny'), text: 'Negar' }),
    ]),
  ])
}

function renderChat() {
  const chat = state.open
  if (!chat) return renderList()
  const thread = el('div', { class: 'thread' }, (chat.items ?? []).map(renderItem))
  for (const ask of chat.pending ?? []) thread.append(renderAsk(chat, ask))
  if (chat.busy && !(chat.pending ?? []).length) {
    thread.append(el('div', { class: 'working' }, [el('i', { text: '✶' }), 'Trabalhando…']))
  }
  const scroll = el('div', { class: 'scroll' }, [thread])
  const input = el('textarea', {
    rows: 1,
    placeholder: `Mensagem para ${chat.title}`,
    enterkeyhint: 'send',
    oninput: (event) => {
      event.target.style.height = 'auto'
      event.target.style.height = `${Math.min(event.target.scrollHeight, 160)}px`
    },
  })
  input.value = chat.draft ?? ''
  input.addEventListener('input', () => (chat.draft = input.value))
  const submit = () => {
    const text = input.value.trim()
    if (!text) return
    send({ type: 'send', chat: chat.id, text })
    chat.items = [...(chat.items ?? []), { kind: 'user', text }]
    chat.busy = true
    chat.draft = ''
    renderChat()
  }
  const action = chat.busy
    ? el('button', { 'data-stop': 'true', 'aria-label': 'Parar', onclick: () => send({ type: 'interrupt', chat: chat.id }), text: '■' })
    : el('button', { 'aria-label': 'Enviar', onclick: submit, text: '↑' })
  const children = [
    header({ title: chat.title, sub: chat.project || chat.agent, back: () => closeChat() }),
  ]
  if (!state.desktopOnline) children.push(el('div', { class: 'banner', text: 'Athena offline: as mensagens chegam quando ele voltar.' }))
  children.push(scroll, el('div', { class: 'composer' }, [input, action]))
  const keepFocus = document.activeElement?.tagName === 'TEXTAREA'
  app.replaceChildren(...children)
  scroll.scrollTop = scroll.scrollHeight
  if (keepFocus) input.focus()
}

function render() {
  if (state.scanner) return
  if (!signedIn()) return renderPair()
  if (state.open) return renderChat()
  return renderList()
}

// ---- relay ----

function send(message) {
  if (state.socket && state.socket.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify(message))
  }
}

function openChat(id) {
  const summary = state.chats.find((c) => c.id === id)
  state.open = { id, title: summary?.title ?? 'Chat', agent: summary?.agent, project: summary?.project, items: [], pending: [], busy: summary?.busy }
  send({ type: 'open', chat: id })
  renderChat()
}

function closeChat() {
  if (state.open) send({ type: 'close', chat: state.open.id })
  state.open = null
  renderList()
}

function onMessage(message) {
  switch (message.type) {
    case 'welcome':
      state.connected = true
      state.retry = 0
      state.error = ''
      state.replaced = false
      if (!state.token) state.viaCookie = true
      send({ type: 'list' })
      if (state.open) send({ type: 'open', chat: state.open.id })
      break
    case 'presence':
      state.desktopOnline = message.desktops > 0
      if (state.desktopOnline) send({ type: 'list' })
      break
    case 'chats':
      state.chats = Array.isArray(message.chats) ? message.chats : []
      break
    case 'icons':
      if (message.icons && typeof message.icons === 'object') {
        for (const [id, url] of Object.entries(message.icons)) {
          // Only pictures the desktop drew itself; nothing that could load from elsewhere.
          if (typeof url === 'string' && url.startsWith('data:image/')) state.icons[id] = url
        }
      }
      break
    case 'chat':
      if (state.open && message.id === state.open.id) {
        const draft = state.open.draft
        state.open = { ...state.open, ...message, draft }
      }
      break
    case 'error':
      if (message.error === 'unauthorized') {
        const hadSession = Boolean(state.token) || state.viaCookie
        saveToken(null)
        state.token = null
        state.viaCookie = false
        state.error = hadSession
          ? 'Este celular saiu da conta. Escaneie o QR code de novo no Athena.'
          : ''
      } else if (message.error === 'replaced') {
        state.replaced = true
        state.error = 'Outro aparelho conectou no lugar deste. Volte para esta tela para reconectar.'
      }
      break
    default:
      return
  }
  render()
}

function connect() {
  if (state.socket) return
  state.replaced = false
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
  const socket = new WebSocket(`${scheme}://${location.host}/relay`)
  state.socket = socket
  socket.addEventListener('open', () => {
    // Without a stored token the server falls back to the pairing cookie.
    socket.send(JSON.stringify({ type: 'hello', role: 'mobile', token: state.token || '', name: navigator.platform || 'phone' }))
  })
  socket.addEventListener('message', (event) => {
    try {
      onMessage(JSON.parse(event.data))
    } catch {
      // Ignore anything that is not ours.
    }
  })
  socket.addEventListener('close', () => {
    state.connected = false
    state.socket = null
    if (!signedIn() || state.replaced) return render()
    // Phones sleep and switch networks; come back with a growing pause.
    const delay = Math.min(15_000, 1000 * 2 ** state.retry++)
    setTimeout(connect, delay)
    render()
  })
}

async function pairWithCode(code) {
  try {
    const response = await fetch('/relay/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    if (!response.ok) throw new Error()
    const body = await response.json()
    state.token = body.token
    state.error = ''
    saveToken(body.token)
  } catch {
    state.error = 'Este QR code expirou ou já foi usado. Gere um novo no Athena e escaneie de novo.'
  }
}

async function pairFromHash() {
  const match = /[#&]pair=([A-Za-z0-9_-]+)/.exec(location.hash)
  if (!match) return
  history.replaceState(null, '', location.pathname)
  await pairWithCode(match[1])
}

function signedIn() {
  return Boolean(state.token) || state.viaCookie
}

// Coming back to the page reconnects at once instead of waiting out the retry pause.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || state.socket) return
  state.retry = 0
  if (signedIn() || state.replaced) connect()
})
window.addEventListener('online', () => {
  state.retry = 0
  if (signedIn() && !state.socket) connect()
})

;(async () => {
  state.token = loadToken()
  await pairFromHash()
  render()
  connect()
})()
