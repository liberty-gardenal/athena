// Athena remote: the phone side of the relay. It lists the chats open in Athena on the desktop and
// every chat of each project, starts new ones, shows one live (with tool details, the plan and the
// agents at work), sends messages and photos, switches model and mode, answers permission prompts
// and stops a running turn. Nothing is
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
  /** Every chat tab of each project on the desktop, running or not. */
  projects: [],
  /** Agents a new chat can start with. */
  agents: [],
  /** The list screen shows the chats at work or every project. */
  view: 'chats',
  /** A new chat asked for, opened when the desktop says which it is. */
  pendingNew: null,
  /** Tool rows unfolded, by a key that survives a refresh. */
  expanded: new Set(),
  /** The chat's settings sheet is open. */
  sheet: false,
  /**
   * Hermes on the server, reached without the desktop: whether this account may use it, its
   * agents, the agent and conversation in view, and the answer being waited for.
   */
  hermes: {
    available: false,
    agents: ['default'],
    agent: null,
    sessions: [],
    loading: false,
    open: null, // { id, title, messages: [{ role, text }], busy, error }
    error: '',
  },
}

const MODE_LABELS = {
  default: 'Pedir aprovação',
  acceptEdits: 'Aceitar edições',
  plan: 'Planejar',
  auto: 'Automático',
  bypassPermissions: 'Sem aprovação',
}
const AGENT_NAMES = {
  claude: 'Claude',
  codex: 'Codex',
  hermes: 'Hermes',
  grok: 'Grok',
  antigravity: 'Antigravity',
  kimi: 'Kimi',
}
/** Photos are made small enough for the relay: at most this many per message, this big each. */
const PHOTO_LIMIT = 3
const PHOTO_BYTES = 190_000
const PHOTO_SIDE = 1280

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
  return text.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  )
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
    .replace(
      /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
    )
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
  // NUL marks where a code block was set aside; it cannot appear in the escaped text.
  // eslint-disable-next-line no-control-regex
  return out.join('').replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[Number(i)])
}

function markdownNode(text) {
  const node = el('div')
  node.innerHTML = markdown(text)
  return node
}

const AGENT_LETTER = {
  claude: 'C',
  hermes: 'H',
  grok: 'G',
  antigravity: 'A',
  kimi: 'K',
  codex: 'X',
}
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
    return el('span', { class: 'avatar avatar-photo' }, [
      el('img', { src: '/m/agents/hermes.png', alt: '' }),
    ])
  }
  const icon = chat.projectId ? state.icons[chat.projectId] : null
  const face = icon
    ? el('img', { src: icon, alt: '' })
    : el('span', {
        class: 'initial',
        text: (chat.project || chat.title || '?').trim().charAt(0).toUpperCase(),
      })
  return el('span', { class: icon ? 'avatar avatar-photo' : 'avatar', 'data-agent': chat.agent }, [
    face,
    agentBadge(chat.agent),
  ])
}

function header({ title, sub, back, action }) {
  return el('header', { class: 'bar' }, [
    back
      ? el('button', { class: 'back', 'aria-label': 'Voltar', onclick: back, text: '‹' })
      : el('img', { src: '/m/icon.png', alt: '' }),
    el('div', { class: 'title' }, [title, sub ? el('span', { class: 'sub', text: sub }) : null]),
    action ?? null,
    el('span', {
      class: 'status-dot',
      'data-on': String(state.connected && state.desktopOnline),
      title: state.desktopOnline ? 'Athena conectado' : 'Athena offline',
    }),
  ])
}

// ---- photos: shrunk on the phone so they fit the relay ----

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(url)
      resolve(image)
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('image'))
    }
    image.src = url
  })
}

/** A JPEG of the photo, scaled and compressed until it fits; null when it never does. */
async function shrinkPhoto(file) {
  const image = await loadImage(file)
  let side = PHOTO_SIDE
  for (let attempt = 0; attempt < 6; attempt++) {
    const scale = Math.min(1, side / Math.max(image.naturalWidth, image.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height)
    for (const quality of [0.8, 0.65, 0.5]) {
      const data = canvas.toDataURL('image/jpeg', quality).split(',')[1] ?? ''
      if (data && data.length <= PHOTO_BYTES) return { mediaType: 'image/jpeg', data }
    }
    side = Math.round(side * 0.75)
  }
  return null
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
      el('button', {
        class: 'primary-button',
        onclick: () => void startScanner(),
        text: 'Escanear QR code',
      }),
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
      el('p', {
        class: 'scan-hint',
        text: state.scanner?.hint || 'Aponte para o QR code que o Athena mostra.',
      }),
    ]),
  )
  return video
}

async function startScanner() {
  if (!navigator.mediaDevices?.getUserMedia || typeof window.jsQR !== 'function') {
    state.error =
      'Este navegador não deixa usar a câmera aqui. Use a câmera do celular ou cole o link.'
    return renderPair()
  }
  let stream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment' },
      audio: false,
    })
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
      const found = window.jsQR(frame.data, frame.width, frame.height, {
        inversionAttempts: 'attemptBoth',
      })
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

function renderProjects(list) {
  if (!state.projects.length) {
    list.append(
      el('div', { class: 'center' }, [
        el('p', {
          text: state.desktopOnline
            ? 'Nenhum projeto com chats no Athena.'
            : 'Esperando o Athena do computador.',
        }),
      ]),
    )
    return
  }
  for (const project of state.projects) {
    const card = el('section', { class: 'project' }, [
      el('div', { class: 'project-head' }, [
        avatar({ projectId: project.id, project: project.name, title: project.name, agent: '' }),
        el('strong', { text: project.name }),
      ]),
    ])
    for (const chat of project.chats) {
      card.append(
        el(
          'button',
          { class: 'project-chat', onclick: () => openChat(chat.id, { start: !chat.running }) },
          [
            agentBadge(chat.agent),
            el('span', { class: 'project-chat-title', text: chat.title }),
            chat.busy
              ? el('span', { class: 'pill', 'data-kind': 'busy', text: 'Trabalhando' })
              : el('span', {
                  class: 'project-chat-state',
                  text: chat.running ? 'aberto' : 'parado',
                }),
          ],
        ),
      )
    }
    card.append(
      el(
        'div',
        { class: 'project-new' },
        state.agents.map((agent) =>
          el('button', {
            class: 'link-button',
            disabled: state.pendingNew !== null,
            onclick: () => newChat(project.id, agent),
            text:
              state.pendingNew?.project === project.id && state.pendingNew?.agent === agent
                ? 'Abrindo…'
                : `+ Novo chat ${AGENT_NAMES[agent] ?? agent}`,
          }),
        ),
      ),
    )
    list.append(card)
  }
}

function newChat(project, agent) {
  const ref = `${Date.now()}`
  state.pendingNew = { ref, project, agent }
  send({ type: 'new', project, agent, ref })
  render()
  // A desktop that never answers lets the buttons work again.
  setTimeout(() => {
    if (state.pendingNew?.ref !== ref) return
    state.pendingNew = null
    render()
  }, 20_000)
}

function renderList() {
  const children = [header({ title: 'Athena', sub: state.desktopOnline ? 'Athena conectado' : '' })]
  // Hermes lives on the server: its tab works with the computer off.
  if (!state.desktopOnline && state.view !== 'hermes') {
    children.push(
      el('div', {
        class: 'banner',
        text: 'O Athena do computador está offline. Abra o app para continuar.',
      }),
    )
  }
  children.push(
    el('div', { class: 'tabs', role: 'tablist' }, [
      el('button', {
        role: 'tab',
        'aria-selected': String(state.view === 'chats'),
        onclick: () => {
          state.view = 'chats'
          render()
        },
        text: `Em andamento${state.chats.length ? ` (${state.chats.length})` : ''}`,
      }),
      el('button', {
        role: 'tab',
        'aria-selected': String(state.view === 'projects'),
        onclick: () => {
          state.view = 'projects'
          render()
        },
        text: 'Projetos',
      }),
      state.hermes.available
        ? el('button', {
            role: 'tab',
            class: 'tab-hermes',
            'aria-selected': String(state.view === 'hermes'),
            onclick: () => {
              state.view = 'hermes'
              render()
            },
            text: 'Hermes',
          })
        : null,
    ]),
  )
  const list = el('div', { class: 'chats' })
  if (state.view === 'hermes') {
    renderHermes(list)
  } else if (state.view === 'projects') {
    renderProjects(list)
  } else if (!state.chats.length) {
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
  for (const chat of state.view === 'chats' ? state.chats : []) {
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
  if (state.view === 'chats' && state.chats.length) {
    list.append(
      el('p', { class: 'list-hint', text: 'Outros chats e novos chats ficam em Projetos.' }),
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
  if (item.kind === 'notice')
    return el('div', { class: 'notice', 'data-tone': item.tone, text: item.text })
  if (item.kind === 'assistant') {
    return el(
      'div',
      { class: 'msg-assistant' },
      (item.blocks ?? []).map((block) => {
        if (block.type === 'text') return markdownNode(block.text)
        if (block.type === 'thinking') return el('div', { class: 'thinking', text: 'Pensando…' })
        const key = `${block.name}|${block.summary}|${(block.detail ?? '').slice(0, 60)}`
        const open = state.expanded.has(key)
        const more = Boolean(block.detail || block.output)
        return el('div', { class: 'tool-wrap' }, [
          el(
            'button',
            {
              class: 'tool',
              'data-state': block.state,
              'data-more': String(more),
              'aria-expanded': more ? String(open) : null,
              onclick: () => {
                if (!more) return
                if (open) state.expanded.delete(key)
                else state.expanded.add(key)
                renderChat()
              },
            },
            [
              el('b', { text: block.name }),
              block.summary ? el('span', { text: block.summary }) : null,
            ],
          ),
          open && block.detail ? el('pre', { class: 'tool-detail', text: block.detail }) : null,
          open && block.output ? el('pre', { class: 'tool-output', text: block.output }) : null,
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

function renderProgress(meta) {
  const parts = []
  const todos = meta?.todos ?? []
  if (todos.length) {
    const done = todos.filter((todo) => todo.status === 'completed').length
    parts.push(
      el(
        'details',
        {
          class: 'progress',
          open: state.planOpen ? true : null,
          ontoggle: (event) => (state.planOpen = event.target.open),
        },
        [
          el('summary', { text: `Plano · ${done} de ${todos.length}` }),
          el(
            'ul',
            {},
            todos.map((todo) => el('li', { 'data-status': todo.status, text: todo.content })),
          ),
        ],
      ),
    )
  }
  const running = (meta?.tasks ?? []).filter((task) => task.status === 'running')
  if (running.length) {
    parts.push(
      el('div', { class: 'agents' }, [
        el('strong', {
          text: `${running.length} ${running.length === 1 ? 'agente trabalhando' : 'agentes trabalhando'}`,
        }),
        ...running.map((task) =>
          el('div', { class: 'agent-line' }, [
            el('b', { text: task.agent }),
            ' ',
            task.description,
          ]),
        ),
      ]),
    )
  }
  return parts
}

function renderSheet(chat) {
  const meta = chat.meta ?? {}
  const close = () => {
    state.sheet = false
    renderChat()
  }
  const select = (label, value, options, onchange) =>
    el('label', { class: 'sheet-field' }, [
      el('span', { text: label }),
      el(
        'select',
        { onchange: (event) => onchange(event.target.value) },
        options.map((option) =>
          el('option', {
            value: option.value,
            selected: option.value === value ? true : null,
            text: option.name,
          }),
        ),
      ),
    ])
  const models = meta.models ?? []
  return el(
    'div',
    {
      class: 'sheet-backdrop',
      onclick: (event) => event.target === event.currentTarget && close(),
    },
    [
      el('div', { class: 'sheet' }, [
        el('strong', { text: chat.title }),
        models.length
          ? select('Modelo', meta.model, models, (model) => {
              send({ type: 'set', chat: chat.id, model })
              chat.meta = { ...meta, model }
            })
          : null,
        (meta.modes ?? []).length > 1
          ? select(
              'Modo',
              meta.mode,
              meta.modes.map((mode) => ({ value: mode, name: MODE_LABELS[mode] ?? mode })),
              (mode) => {
                send({ type: 'set', chat: chat.id, mode })
                chat.meta = { ...meta, mode }
              },
            )
          : null,
        meta.context !== null && meta.context !== undefined
          ? el('div', { class: 'sheet-line' }, [
              el('span', { text: 'Contexto usado' }),
              el('b', { text: `${meta.context}%` }),
            ])
          : null,
        el('div', { class: 'sheet-actions' }, [
          el('button', {
            disabled: chat.busy ? true : null,
            onclick: () => {
              send({ type: 'compact', chat: chat.id })
              close()
            },
            text: 'Compactar conversa',
          }),
          el('button', {
            disabled: chat.busy ? true : null,
            onclick: () => {
              send({ type: 'newConversation', chat: chat.id })
              chat.items = []
              close()
            },
            text: 'Nova conversa',
          }),
        ]),
        el('button', { class: 'link-button', onclick: close, text: 'Fechar' }),
      ]),
    ],
  )
}

function renderChat() {
  const chat = state.open
  if (!chat) return renderList()
  const previous = document.querySelector('.thread-scroll')
  // Reading back up the conversation is not cut short by the next update.
  const pinned =
    !previous || previous.scrollHeight - previous.scrollTop - previous.clientHeight < 80
  const savedTop = previous?.scrollTop ?? 0
  const thread = el('div', { class: 'thread' }, [
    ...renderProgress(chat.meta),
    ...(chat.items ?? []).map(renderItem),
  ])
  for (const ask of chat.pending ?? []) thread.append(renderAsk(chat, ask))
  if (chat.busy && !(chat.pending ?? []).length) {
    thread.append(el('div', { class: 'working' }, [el('i', { text: '✶' }), 'Trabalhando…']))
  }
  const scroll = el('div', { class: 'scroll thread-scroll' }, [thread])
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
  const photos = chat.photos ?? []
  const submit = () => {
    const text = input.value.trim()
    if (!text && !photos.length) return
    send({ type: 'send', chat: chat.id, text, images: photos })
    chat.items = [
      ...(chat.items ?? []),
      { kind: 'user', text: text || photos.map((p) => `[${p.label}]`).join(' ') },
    ]
    chat.busy = true
    chat.draft = ''
    chat.photos = []
    chat.photoCount = 0
    renderChat()
  }
  const picker = el('input', {
    type: 'file',
    accept: 'image/*',
    multiple: true,
    hidden: true,
    onchange: async (event) => {
      const files = [...event.target.files].slice(0, PHOTO_LIMIT - photos.length)
      for (const file of files) {
        const photo = await shrinkPhoto(file).catch(() => null)
        if (!photo) continue
        chat.photoCount = (chat.photoCount ?? 0) + 1
        const label = `Imagem ${chat.photoCount}`
        chat.photos = [...(chat.photos ?? []), { ...photo, label }]
        // The token says where in the message the photo belongs, as on the desktop.
        const current = chat.draft ?? ''
        chat.draft = `${current}${current && !current.endsWith(' ') ? ' ' : ''}[${label}] `
      }
      renderChat()
    },
  })
  const attach = el('button', {
    class: 'attach',
    'aria-label': 'Anexar foto',
    disabled: photos.length >= PHOTO_LIMIT ? true : null,
    onclick: () => picker.click(),
    text: '+',
  })
  const strip = photos.length
    ? el(
        'div',
        { class: 'photos' },
        photos.map((photo, index) =>
          el('div', { class: 'photo' }, [
            el('img', { src: `data:${photo.mediaType};base64,${photo.data}`, alt: photo.label }),
            el('span', { text: photo.label }),
            el('button', {
              'aria-label': 'Remover foto',
              onclick: () => {
                chat.photos = photos.filter((_, i) => i !== index)
                chat.draft = (chat.draft ?? '')
                  .replace(`[${photo.label}] `, '')
                  .replace(`[${photo.label}]`, '')
                renderChat()
              },
              text: '×',
            }),
          ]),
        ),
      )
    : null
  const action = chat.busy
    ? el('button', {
        'data-stop': 'true',
        'aria-label': 'Parar',
        onclick: () => send({ type: 'interrupt', chat: chat.id }),
        text: '■',
      })
    : el('button', { 'aria-label': 'Enviar', onclick: submit, text: '↑' })
  const meta = chat.meta ?? {}
  const sub = [
    chat.project || AGENT_NAMES[chat.agent] || chat.agent,
    meta.model
      ? ((meta.models ?? []).find((m) => m.value === meta.model)?.name ?? meta.model)
      : null,
    meta.mode && (meta.modes ?? []).length > 1 ? (MODE_LABELS[meta.mode] ?? meta.mode) : null,
    meta.context !== null && meta.context !== undefined ? `${meta.context}%` : null,
  ]
    .filter(Boolean)
    .join(' · ')
  const children = [
    header({
      title: chat.title,
      sub,
      back: () => closeChat(),
      action: el('button', {
        class: 'more',
        'aria-label': 'Ajustes do chat',
        onclick: () => {
          state.sheet = true
          renderChat()
        },
        text: '⋯',
      }),
    }),
  ]
  if (!state.desktopOnline)
    children.push(
      el('div', {
        class: 'banner',
        text: 'Athena offline: as mensagens chegam quando ele voltar.',
      }),
    )
  children.push(
    scroll,
    el('div', { class: 'composer-wrap' }, [
      strip,
      el('div', { class: 'composer' }, [attach, input, action, picker]),
    ]),
  )
  if (state.sheet) children.push(renderSheet(chat))
  const keepFocus = document.activeElement?.tagName === 'TEXTAREA'
  app.replaceChildren(...children)
  scroll.scrollTop = pinned ? scroll.scrollHeight : savedTop
  if (keepFocus) input.focus()
}

function render() {
  if (state.scanner) return
  if (!signedIn()) return renderPair()
  if (state.hermes.open) return renderHermesChat()
  if (state.open) return renderChat()
  return renderList()
}

// ---- relay ----

function send(message) {
  if (state.socket && state.socket.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify(message))
  }
}

function openChat(id, { start = false } = {}) {
  const summary = state.chats.find((c) => c.id === id)
  const tab = state.projects
    .flatMap((p) => p.chats.map((c) => ({ ...c, project: p.name })))
    .find((c) => c.id === id)
  state.open = {
    id,
    title: summary?.title ?? tab?.title ?? 'Chat',
    agent: summary?.agent ?? tab?.agent,
    project: summary?.project ?? tab?.project,
    items: [],
    pending: [],
    busy: summary?.busy ?? tab?.busy,
  }
  state.sheet = false
  // A chat that is not running starts on the desktop, off screen.
  send({ type: start ? 'start' : 'open', chat: id })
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
      // Signed in for sure now (token or pairing cookie): see whether Hermes is offered.
      if (!state.hermes.available) void loadHermes()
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
    case 'projects':
      state.projects = Array.isArray(message.projects) ? message.projects : []
      state.agents = Array.isArray(message.agents) ? message.agents : []
      // The list screen redraws only when it is on screen; an open chat stays as it is.
      if (state.open) return
      break
    case 'created':
      if (
        state.pendingNew &&
        message.ref === state.pendingNew.ref &&
        typeof message.chat === 'string'
      ) {
        state.pendingNew = null
        openChat(message.chat)
        return
      }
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
        const { draft, photos, photoCount } = state.open
        state.open = { ...state.open, ...message, draft, photos, photoCount }
      } else if (state.open) {
        return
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
        state.error =
          'Outro aparelho conectou no lugar deste. Volte para esta tela para reconectar.'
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
    socket.send(
      JSON.stringify({
        type: 'hello',
        role: 'mobile',
        token: state.token || '',
        name: navigator.platform || 'phone',
      }),
    )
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

// ---- Hermes: on the server, with no desktop in between ----

const HERMES_NAMES = { default: 'Hermes' }

function hermesName(agent) {
  return HERMES_NAMES[agent] ?? agent.charAt(0).toUpperCase() + agent.slice(1).replace(/[-_]/g, ' ')
}

async function hermesApi(path, init = {}) {
  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers: {
      ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
  })
  if (!response.ok) throw new Error(String(response.status))
  return response
}

const agentQuery = () => `agent=${encodeURIComponent(state.hermes.agent ?? 'default')}`

async function loadHermes() {
  try {
    const status = await (await hermesApi('/hermes/status')).json()
    state.hermes.available = Boolean(status.available)
    if (state.hermes.available) {
      state.hermes.agents = (await (await hermesApi('/hermes/agents')).json()).agents
    }
  } catch {
    state.hermes.available = false
  }
  render()
}

async function openHermesAgent(agent) {
  const hermes = state.hermes
  hermes.agent = agent
  hermes.sessions = []
  hermes.loading = true
  hermes.error = ''
  render()
  try {
    hermes.sessions = (await (await hermesApi(`/hermes/sessions?${agentQuery()}`)).json()).sessions
  } catch {
    hermes.error = 'Não consegui falar com o Hermes agora. Tente de novo em instantes.'
  }
  hermes.loading = false
  render()
}

async function openHermesSession(session) {
  const hermes = state.hermes
  hermes.open = { id: session.id, title: session.title || 'Conversa', messages: [], busy: false }
  render()
  try {
    const path = `/hermes/sessions/${session.id}/messages?${agentQuery()}`
    hermes.open.messages = (await (await hermesApi(path)).json()).messages
  } catch {
    hermes.open.error = 'Não consegui carregar esta conversa.'
  }
  render()
}

async function newHermesSession() {
  const hermes = state.hermes
  try {
    const response = await hermesApi(`/hermes/sessions?${agentQuery()}`, {
      method: 'POST',
      body: JSON.stringify({ title: 'Conversa do celular' }),
    })
    const { session } = await response.json()
    hermes.sessions = [session, ...hermes.sessions]
    hermes.open = { id: session.id, title: 'Nova conversa', messages: [], busy: false }
  } catch {
    hermes.error = 'Não consegui começar uma conversa no Hermes.'
  }
  render()
}

/** One block of Hermes' event stream: its event name and its JSON data. */
function parseHermesEvent(block) {
  let event = ''
  let data = ''
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data += line.slice(5).trim()
  }
  try {
    return { event, data: data ? JSON.parse(data) : {} }
  } catch {
    return { event, data: {} }
  }
}

async function sendHermes(text) {
  const chat = state.hermes.open
  if (!chat || chat.busy || !text.trim()) return
  chat.messages.push({ role: 'user', text: text.trim() })
  chat.busy = true
  chat.error = ''
  render()
  try {
    const response = await hermesApi(`/hermes/sessions/${chat.id}/chat?${agentQuery()}`, {
      method: 'POST',
      body: JSON.stringify({ message: text.trim() }),
    })
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let cut
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const { event, data } = parseHermesEvent(buffer.slice(0, cut))
        buffer = buffer.slice(cut + 2)
        if (event === 'assistant.completed' && typeof data.content === 'string') {
          chat.messages.push({ role: 'assistant', text: data.content })
          render()
        } else if (event === 'error') {
          chat.error = 'O Hermes parou com um erro. Tente de novo.'
        }
      }
    }
  } catch {
    chat.error = 'A conexão com o Hermes caiu antes da resposta. A conversa foi guardada lá.'
  }
  chat.busy = false
  render()
}

function hermesAvatar(agent) {
  return el('span', { class: 'hermes-avatar', 'aria-hidden': 'true' }, [
    agent === 'default'
      ? el('img', { src: '/m/agents/hermes.png', alt: '' })
      : hermesName(agent).charAt(0),
  ])
}

function renderHermes(list) {
  const hermes = state.hermes
  list.classList.add('hermes')
  if (!hermes.agent) {
    list.append(
      el('div', { class: 'hermes-hero' }, [
        el('strong', { text: 'Hermes' }),
        el('span', { text: 'Roda no servidor: funciona com o computador desligado.' }),
      ]),
      el('p', { class: 'hermes-label', text: 'Agentes' }),
    )
    for (const agent of hermes.agents) {
      list.append(
        el('button', { class: 'hermes-agent', onclick: () => void openHermesAgent(agent) }, [
          hermesAvatar(agent),
          el('div', { class: 'chat-meta' }, [
            el('strong', { text: hermesName(agent) }),
            el('span', { text: agent === 'default' ? 'Agente principal' : `Perfil ${agent}` }),
          ]),
          el('span', { class: 'hermes-chevron', text: '›' }),
        ]),
      )
    }
    return
  }
  list.append(
    el('button', {
      class: 'hermes-back',
      onclick: () => {
        hermes.agent = null
        render()
      },
      text: '‹ Agentes',
    }),
    el('div', { class: 'hermes-agent hermes-agent-head' }, [
      hermesAvatar(hermes.agent),
      el('div', { class: 'chat-meta' }, [
        el('strong', { text: hermesName(hermes.agent) }),
        el('span', {
          text: hermes.loading ? 'Carregando…' : `${hermes.sessions.length} conversas do celular`,
        }),
      ]),
    ]),
    el('button', {
      class: 'hermes-new',
      onclick: () => void newHermesSession(),
      text: '+ Nova conversa',
    }),
  )
  if (hermes.error) list.append(el('div', { class: 'banner', text: hermes.error }))
  for (const session of hermes.sessions) {
    list.append(
      el('button', { class: 'chat-row', onclick: () => void openHermesSession(session) }, [
        el('div', { class: 'chat-meta' }, [
          el('strong', { text: session.title || 'Conversa' }),
          el('span', {
            text: [
              session.startedAt ? new Date(session.startedAt * 1000).toLocaleString('pt-BR') : '',
              session.messages ? `${session.messages} mensagens` : '',
            ]
              .filter(Boolean)
              .join(' · '),
          }),
        ]),
      ]),
    )
  }
}

function renderHermesChat() {
  const hermes = state.hermes
  const chat = hermes.open
  const scroll = el('div', { class: 'scroll hermes-thread' })
  if (!chat.messages.length && !chat.busy) {
    scroll.append(
      el('div', { class: 'center' }, [
        el('p', { text: `Peça algo ao ${hermesName(hermes.agent ?? 'default')}.` }),
      ]),
    )
  }
  for (const message of chat.messages) {
    const bubble = el('div', { class: 'hermes-msg', 'data-role': message.role })
    bubble.append(message.role === 'assistant' ? markdownNode(message.text) : message.text)
    scroll.append(bubble)
  }
  if (chat.busy) scroll.append(el('div', { class: 'hermes-msg hermes-wait', text: 'Trabalhando…' }))
  if (chat.error) scroll.append(el('div', { class: 'banner', text: chat.error }))
  const input = el('textarea', {
    rows: '1',
    placeholder: `Mensagem para ${hermesName(hermes.agent ?? 'default')}`,
  })
  const submit = () => {
    const text = input.value
    input.value = ''
    void sendHermes(text)
  }
  app.replaceChildren(
    header({
      title: chat.title,
      sub: `${hermesName(hermes.agent ?? 'default')} · no servidor`,
      back: () => {
        hermes.open = null
        void openHermesAgent(hermes.agent ?? 'default')
      },
    }),
    scroll,
    el('div', { class: 'composer hermes-composer' }, [
      input,
      el('button', { onclick: submit, disabled: chat.busy, text: 'Enviar' }),
    ]),
  )
  scroll.scrollTop = scroll.scrollHeight
}

;(async () => {
  state.token = loadToken()
  await pairFromHash()
  render()
  connect()
  void loadHermes()
})()
