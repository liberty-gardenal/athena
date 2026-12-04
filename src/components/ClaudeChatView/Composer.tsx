import { getCurrentWebview } from '@tauri-apps/api/webview'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import {
  ArrowUp,
  ChevronDown,
  FileText,
  Film,
  Globe,
  Network,
  Paperclip,
  Slash,
  Square,
  X,
} from 'lucide-react'
import {
  type ClipboardEvent,
  type KeyboardEvent,
  memo,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import { attachmentsText, baseName, isImagePath, isVideoPath } from '../../lib/claudeChat/chatMedia'
import {
  imageToken,
  insertAt,
  removeToken,
  splitImageTokens,
  tokenAtCaret,
} from '../../lib/claudeChat/imageTokens'
import {
  insertMention,
  mentionQueryAt,
  projectFiles,
  rankFiles,
  slashQueryOf,
} from '../../lib/claudeChat/mentions'
import type { ChatCommand, ChatImage, ChatModel } from '../../lib/claudeChat/protocol'
import { useT } from '../../lib/i18n'
import { allowMediaFile, mediaUrl } from '../../lib/media'
import { Dropdown } from '../ui/Dropdown'
import { CommandPalette, ContextRing, ModeMenu, type PaletteSection } from './ChatMenus'
import { asMode, type ComposerMode, effortLabelKey, MODE_ICONS, MODE_LABELS } from './chatModes'
import styles from './ClaudeChatView.module.css'
import { CousinsChip } from './CousinsChip'

export type { ComposerMode } from './chatModes'

const IMAGE_LIMIT_BYTES = 5 * 1024 * 1024
/** Rows a `/` or `@` menu holds; it scrolls, and typing narrows it. */
const MENU_LIMIT = 60

function readImage(file: File): Promise<ChatImage | null> {
  if (!file.type.startsWith('image/') || file.size > IMAGE_LIMIT_BYTES) return Promise.resolve(null)
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => {
      const url = String(reader.result ?? '')
      const comma = url.indexOf(',')
      resolve(comma > 0 ? { mediaType: file.type, data: url.slice(comma + 1) } : null)
    }
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(file)
  })
}

const isTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

/** A dropped or picked image file as an inline attachment, read through the media scheme. */
async function readImagePath(path: string): Promise<ChatImage | null> {
  try {
    await allowMediaFile(path)
    const blob = await (await fetch(mediaUrl(path))).blob()
    return await readImage(new File([blob], baseName(path), { type: blob.type || 'image/png' }))
  } catch {
    return null
  }
}

type Props = {
  busy: boolean
  disabled: boolean
  models: ChatModel[]
  model: string
  mode: string
  modes: ComposerMode[]
  effort: string | null
  commands: ChatCommand[]
  contextUsage: number
  autoCompactAt: number
  focusToken: number
  /** The chat's folder: `@` lists its files. */
  cwd?: string
  /** Text to put into the input, such as a timestamped note on a video; a new token inserts it. */
  insertRequest?: { token: number; text: string } | null
  /** Extra palette sections the chat view owns (session, MCP, accounts). */
  paletteSections: (insertText: (text: string) => void) => PaletteSection[]
  onSend: (text: string, images: ChatImage[]) => void
  onStop: () => void
  onModelChange: (model: string) => void
  onModeChange: (mode: string) => void
  onEffortChange: (level: string) => void
  /** Claude only: other agents have no `/compact`, so the ring and its palette rows go away. */
  onCompact?: () => void
  /** Names the agent in the placeholder when it is not Claude. */
  agentName?: string
  /** Claude only: master mode, where the chat leads a team of subagents. */
  master?: { on: boolean; onToggle: () => void }
  /** Claude only: whether the chat may act in the person's own Chrome. */
  chrome?: { on: boolean; onToggle: () => void }
  /** Claude only: cousin agents connected to this chat. */
  cousins?: { on: readonly string[]; onChange: (cousins: string[]) => void }
  /** More chips beside Master (a Codex chat's cousin link). */
  extraChips?: ReactNode
}

export const Composer = memo(function Composer({
  busy,
  disabled,
  models,
  model,
  mode,
  modes,
  effort,
  commands,
  contextUsage,
  autoCompactAt,
  focusToken,
  cwd,
  insertRequest,
  paletteSections,
  onSend,
  onStop,
  onModelChange,
  onModeChange,
  onEffortChange,
  onCompact,
  agentName,
  master,
  cousins,
  extraChips,
  chrome,
}: Props) {
  const t = useT()
  const [text, setText] = useState('')
  const [images, setImages] = useState<ChatImage[]>([])
  /** Files other than images go to the agent as paths: videos, documents, folders of footage. */
  const [files, setFiles] = useState<string[]>([])
  const [dropActive, setDropActive] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [menuIndex, setMenuIndex] = useState(0)
  const [menuDismissed, setMenuDismissed] = useState(false)
  const [caret, setCaret] = useState(0)
  const [projectList, setProjectList] = useState<string[] | null>(null)
  const menuRef = useRef<HTMLUListElement | null>(null)
  const [modeOpen, setModeOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const areaRef = useRef<HTMLTextAreaElement | null>(null)
  const mirrorRef = useRef<HTMLDivElement | null>(null)
  /** Images get numbered per message: `Image 1`, `Image 2`… */
  const imageNumber = useRef(0)
  const textRef = useRef(text)
  textRef.current = text
  const fileRef = useRef<HTMLInputElement | null>(null)

  useLayoutEffect(() => {
    const area = areaRef.current
    if (!area) return
    area.style.height = 'auto'
    area.style.height = `${Math.min(area.scrollHeight, 260)}px`
  }, [text])

  useEffect(() => {
    areaRef.current?.focus({ preventScroll: true })
  }, [focusToken])

  const currentModel = models.find((m) => m.value === model)
  const effortLevels = currentModel?.effortLevels ?? []
  const effectiveEffort =
    effort && effortLevels.includes(effort)
      ? effort
      : (effortLevels.find((level) => level === 'high') ?? effortLevels[0] ?? '')

  const slashQuery = slashQueryOf(text)
  const matches = useMemo(() => {
    if (slashQuery === undefined) return []
    const query = slashQuery.toLowerCase()
    // Name first, then description: "/design" finds frontend-design and apple-design.
    const rank = (command: ChatCommand) => {
      const name = command.name.toLowerCase()
      if (name.startsWith(query)) return 0
      if (name.includes(query)) return 1
      return command.description.toLowerCase().includes(query) ? 2 : -1
    }
    return commands
      .map((command) => ({ command, score: rank(command) }))
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => a.score - b.score || a.command.name.localeCompare(b.command.name))
      .slice(0, MENU_LIMIT)
      .map((entry) => entry.command)
  }, [commands, slashQuery])

  const mentionQuery = slashQuery === undefined && cwd ? mentionQueryAt(text, caret) : undefined
  const mentioning = mentionQuery !== undefined
  useEffect(() => {
    if (!mentioning || !cwd) return
    let live = true
    void projectFiles(cwd).then((files) => {
      if (live) setProjectList(files)
    })
    return () => {
      live = false
    }
  }, [mentioning, cwd])
  const fileMatches = useMemo(
    () =>
      mentionQuery === undefined ? [] : rankFiles(projectList ?? [], mentionQuery, MENU_LIMIT),
    [mentionQuery, projectList],
  )

  const menuCount = slashQuery !== undefined ? matches.length : fileMatches.length
  const menuOpen = menuCount > 0 && !menuDismissed

  useEffect(() => {
    setMenuIndex(0)
  }, [slashQuery, mentionQuery])

  useEffect(() => {
    menuRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [menuIndex])

  const syncCaret = () => setCaret(areaRef.current?.selectionStart ?? 0)

  const insertText = (value: string) => {
    setText((current) =>
      current && !current.endsWith(' ') ? `${current} ${value}` : `${current}${value}`,
    )
    setMenuDismissed(false)
    window.requestAnimationFrame(() => {
      const area = areaRef.current
      if (!area) return
      area.focus()
      area.setSelectionRange(area.value.length, area.value.length)
      setCaret(area.value.length)
    })
  }

  useEffect(() => {
    if (insertRequest) insertText(insertRequest.text)
    // Only a new token inserts; the text alone repeats when the same note is asked twice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insertRequest?.token])

  const submit = () => {
    if (disabled || (!text.trim() && images.length === 0 && files.length === 0)) return
    onSend(attachmentsText(text, files), images)
    setText('')
    setImages([])
    setFiles([])
    imageNumber.current = 0
  }

  /**
   * Adds images and drops a token for each where the caret is, so the text says which picture a
   * sentence is about; the message carries each image right after its token.
   */
  const attachImages = (added: readonly ChatImage[]) => {
    if (!added.length) return
    const labelled = added.map((image) => {
      imageNumber.current += 1
      return { ...image, label: t('claudeChat.imageToken', { n: imageNumber.current }) }
    })
    const area = areaRef.current
    const current = textRef.current
    const caret = area && document.activeElement === area ? area.selectionStart : current.length
    const next = insertAt(
      current,
      caret,
      labelled.map((image) => imageToken(image.label)).join(' '),
    )
    setText(next.text)
    setImages((list) => [...list, ...labelled])
    window.requestAnimationFrame(() => {
      const target = areaRef.current
      if (!target) return
      target.focus()
      target.setSelectionRange(next.caret, next.caret)
      setCaret(next.caret)
    })
  }

  const removeImage = (image: ChatImage) => {
    setImages((list) => list.filter((item) => item !== image))
    if (image.label) setText((current) => removeToken(current, image.label as string))
  }

  /** Images ride inline (small enough to send); everything else is handed over by path. */
  const addPaths = async (paths: readonly string[]) => {
    const others: string[] = []
    const read: Promise<ChatImage | null>[] = []
    for (const path of paths) {
      if (isImagePath(path)) read.push(readImagePath(path))
      else others.push(path)
    }
    const loaded = (await Promise.all(read)).filter((image): image is ChatImage => image !== null)
    attachImages(loaded)
    if (others.length) {
      setFiles((current) => [...current, ...others.filter((path) => !current.includes(path))])
    }
    areaRef.current?.focus()
  }

  const pickAttachments = async () => {
    if (!isTauri()) {
      fileRef.current?.click()
      return
    }
    const picked = await openDialog({ multiple: true, directory: false }).catch(() => null)
    const paths = Array.isArray(picked) ? picked : typeof picked === 'string' ? [picked] : []
    if (paths.length) await addPaths(paths)
  }

  const addPathsRef = useRef(addPaths)
  useLayoutEffect(() => {
    addPathsRef.current = addPaths
  })

  // Files dropped anywhere on this chat attach here; the native drop event carries real paths.
  useEffect(() => {
    if (!isTauri()) return
    let unlisten: (() => void) | null = null
    let disposed = false
    const over = (position: { x: number; y: number }) => {
      const dpr = window.devicePixelRatio || 1
      const target = document.elementFromPoint(position.x / dpr, position.y / dpr)
      const chat = rootRef.current?.closest(`.${styles.root}`) ?? rootRef.current
      return Boolean(target && chat?.contains(target))
    }
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload
        if (payload.type === 'enter' || payload.type === 'over')
          setDropActive(over(payload.position))
        else if (payload.type === 'leave') setDropActive(false)
        else if (payload.type === 'drop') {
          setDropActive(false)
          if (payload.paths.length && over(payload.position)) {
            void addPathsRef.current(payload.paths)
          }
        }
      })
      .then((stop) => {
        if (disposed) stop()
        else unlisten = stop
      })
      .catch(() => undefined)
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  const pickCommand = (command: ChatCommand) => {
    setText(`/${command.name} `)
    setMenuDismissed(true)
    areaRef.current?.focus()
  }

  const pickFile = (path: string) => {
    const next = insertMention(text, caret, path)
    setText(next.text)
    setCaret(next.caret)
    window.requestAnimationFrame(() => {
      areaRef.current?.focus()
      areaRef.current?.setSelectionRange(next.caret, next.caret)
    })
  }

  const pickMenu = (index: number) => {
    if (slashQuery !== undefined) {
      const command = matches[index] ?? matches[0]
      if (command) pickCommand(command)
    } else {
      const path = fileMatches[index] ?? fileMatches[0]
      if (path) pickFile(path)
    }
  }

  const cycleMode = () => {
    const index = modes.indexOf(asMode(mode))
    onModeChange(modes[(index + 1) % modes.length])
  }

  const addFiles = async (files: Iterable<File>) => {
    const read = await Promise.all(Array.from(files).map(readImage))
    const valid = read.filter((image): image is ChatImage => image !== null)
    attachImages(valid)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return
    // An image token goes as one piece, and the image with it.
    if ((event.key === 'Backspace' || event.key === 'Delete') && !event.metaKey && !event.altKey) {
      const area = event.currentTarget
      if (area.selectionStart === area.selectionEnd) {
        const image = tokenAtCaret(
          area.value,
          area.selectionStart,
          images,
          event.key === 'Backspace' ? 'before' : 'after',
        )
        if (image?.label) {
          event.preventDefault()
          const token = imageToken(image.label)
          const start =
            event.key === 'Backspace' ? area.selectionStart - token.length : area.selectionStart
          const next = area.value.slice(0, start) + area.value.slice(start + token.length)
          setText(next)
          setImages((list) => list.filter((item) => item !== image))
          window.requestAnimationFrame(() => {
            areaRef.current?.setSelectionRange(start, start)
            setCaret(start)
          })
          return
        }
      }
    }
    if (menuOpen) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const step = event.key === 'ArrowDown' ? 1 : -1
        setMenuIndex((index) => (index + step + menuCount) % menuCount)
        return
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
        event.preventDefault()
        pickMenu(menuIndex)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setMenuDismissed(true)
        return
      }
    }
    if (event.key === 'Tab' && event.shiftKey) {
      event.preventDefault()
      cycleMode()
      return
    }
    if (event.key === 'Escape' && busy) {
      event.preventDefault()
      event.stopPropagation()
      onStop()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      submit()
    }
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files).filter((file) =>
      file.type.startsWith('image/'),
    )
    if (!files.length) return
    event.preventDefault()
    void addFiles(files)
  }

  const current = asMode(mode)
  const ModeIcon = MODE_ICONS[current]
  const modelOptions = models.length
    ? models.map((m) => ({
        value: m.value,
        label: (
          <span className={styles.modelOption}>
            <span>{m.displayName}</span>
            {m.description ? (
              <span className={styles.modelDescription}>{m.description}</span>
            ) : null}
          </span>
        ),
        searchText: `${m.displayName} ${m.description ?? ''}`,
      }))
    : [{ value: model, label: model }]
  const effortKey = effortLabelKey(effectiveEffort)

  const sections: PaletteSection[] = [
    {
      title: t('claudeChat.paletteContext'),
      actions: [
        {
          id: 'attach',
          label: t('claudeChat.attachImage'),
          run: () => void pickAttachments(),
        },
        {
          id: 'mention',
          label: t('claudeChat.mentionFile'),
          hint: '@',
          run: () => insertText('@'),
        },
        ...(onCompact
          ? [
              {
                id: 'compact',
                label: t('claudeChat.compactNow'),
                hint: `${Math.round(contextUsage * 100)}%`,
                disabled: busy,
                run: onCompact,
              },
            ]
          : []),
        {
          id: 'clear',
          label: t('claudeChat.clearConversation'),
          hint: '/clear',
          disabled: busy || !onCompact,
          run: () => onSend('/clear', []),
        },
      ],
    },
    {
      title: t('claudeChat.paletteModel'),
      actions: models.map((m) => ({
        id: `model:${m.value}`,
        label: m.displayName,
        hint: m.value === model ? '✓' : m.description,
        run: () => onModelChange(m.value),
      })),
    },
    {
      title: t('claudeChat.paletteMode'),
      actions: modes.map((value) => ({
        id: `mode:${value}`,
        label: t(MODE_LABELS[value]),
        hint: value === current ? '✓' : undefined,
        run: () => onModeChange(value),
      })),
    },
    ...paletteSections(insertText),
  ]

  return (
    <div ref={rootRef} className={styles.composer} data-mode={current} data-drop={dropActive}>
      {menuOpen && mentionQuery !== undefined ? (
        <ul
          ref={menuRef}
          className={styles.commandMenu}
          role="listbox"
          aria-label={t('claudeChat.mentionFiles')}
        >
          {fileMatches.map((path, index) => {
            const slash = path.lastIndexOf('/')
            return (
              <li key={path}>
                <button
                  type="button"
                  role="option"
                  aria-selected={index === menuIndex}
                  className={styles.commandItem}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setMenuIndex(index)}
                  onClick={() => pickFile(path)}
                >
                  <FileText size={12} className={styles.mentionIcon} />
                  <span className={styles.commandName}>{path.slice(slash + 1)}</span>
                  <span className={styles.commandDescription}>
                    {slash > 0 ? path.slice(0, slash) : ''}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      ) : menuOpen ? (
        <ul
          ref={menuRef}
          className={styles.commandMenu}
          role="listbox"
          aria-label={t('claudeChat.commands')}
        >
          {matches.map((command, index) => (
            <li key={command.name}>
              <button
                type="button"
                role="option"
                aria-selected={index === menuIndex}
                className={styles.commandItem}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setMenuIndex(index)}
                onClick={() => pickCommand(command)}
              >
                <span className={styles.commandName}>
                  /{command.name}
                  {command.argumentHint ? (
                    <span className={styles.commandHint}> {command.argumentHint}</span>
                  ) : null}
                </span>
                <span className={styles.commandDescription}>{command.description}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        sections={sections}
        commands={commands}
        onCommand={pickCommand}
      />

      {images.length ? (
        <div className={styles.attachments}>
          {images.map((image, index) => (
            <div key={index} className={styles.attachment} title={image.label}>
              <img src={`data:${image.mediaType};base64,${image.data}`} alt={image.label ?? ''} />
              {image.label ? <span className={styles.attachmentLabel}>{image.label}</span> : null}
              <button
                type="button"
                className={styles.attachmentRemove}
                aria-label={t('claudeChat.removeImage')}
                title={t('claudeChat.removeImage')}
                onClick={() => removeImage(image)}
              >
                <X size={10} />
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {files.length ? (
        <div className={styles.fileChips}>
          {files.map((path) => (
            <span key={path} className={styles.fileChip} title={path}>
              {isVideoPath(path) ? <Film size={12} /> : <FileText size={12} />}
              <span className={styles.fileChipName}>{baseName(path)}</span>
              <button
                type="button"
                className={styles.fileChipRemove}
                aria-label={t('claudeChat.removeAttachment')}
                title={t('claudeChat.removeAttachment')}
                onClick={() => setFiles(files.filter((other) => other !== path))}
              >
                <X size={10} />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      <div className={styles.inputWrap}>
        {/* Draws the image tokens as chips behind the text; the textarea stays plain text. */}
        <div ref={mirrorRef} className={styles.inputMirror} aria-hidden>
          {splitImageTokens(text, images).map((piece, index) =>
            piece.kind === 'text' ? (
              <span key={index}>{piece.text}</span>
            ) : (
              <mark key={index} className={styles.inputToken}>
                {imageToken(piece.image.label as string)}
              </mark>
            ),
          )}
          {/* A trailing newline needs a character after it to take up a line. */}
          {'\u200b'}
        </div>
        <textarea
          ref={areaRef}
          data-chat-input
          className={styles.input}
          onScroll={(event) => {
            if (mirrorRef.current) mirrorRef.current.scrollTop = event.currentTarget.scrollTop
          }}
          rows={1}
          value={text}
          disabled={disabled}
          placeholder={
            busy
              ? t('claudeChat.placeholderBusy')
              : agentName
                ? t('claudeChat.placeholderAgent', { agent: agentName })
                : t('claudeChat.placeholder')
          }
          onChange={(event) => {
            setText(event.target.value)
            setCaret(event.target.selectionStart)
            setMenuDismissed(false)
          }}
          onSelect={syncCaret}
          onClick={syncCaret}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          spellCheck
        />
      </div>

      <div className={styles.composerBar}>
        <div className={styles.composerLeft}>
          <button
            type="button"
            className={styles.iconButton}
            onClick={() => void pickAttachments()}
            title={t('claudeChat.attachImage')}
            aria-label={t('claudeChat.attachImage')}
            disabled={disabled}
          >
            <Paperclip size={14} />
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(event) => {
              if (event.target.files) void addFiles(event.target.files)
              event.target.value = ''
            }}
          />
          <button
            type="button"
            className={styles.iconButton}
            data-active={paletteOpen}
            onClick={() => setPaletteOpen(!paletteOpen)}
            title={t('claudeChat.commands')}
            aria-label={t('claudeChat.commands')}
            aria-expanded={paletteOpen}
            disabled={disabled}
          >
            <Slash size={14} />
          </button>
          {onCompact ? (
            <ContextRing
              usage={contextUsage}
              autoCompactAt={autoCompactAt}
              disabled={disabled || busy}
              onCompact={onCompact}
            />
          ) : null}
          {master ? (
            <button
              type="button"
              className={styles.masterChip}
              data-on={master.on}
              aria-pressed={master.on}
              onClick={master.onToggle}
              title={master.on ? t('agentMap.masterOnHint') : t('agentMap.masterOffHint')}
              disabled={disabled}
            >
              <Network size={13} />
              {t('agentMap.master')}
            </button>
          ) : null}
          {cousins ? (
            <CousinsChip on={cousins.on} disabled={disabled} onChange={cousins.onChange} />
          ) : null}
          {chrome ? (
            <button
              type="button"
              className={styles.masterChip}
              data-on={chrome.on}
              aria-pressed={chrome.on}
              onClick={chrome.onToggle}
              title={chrome.on ? t('claudeChat.chromeOnHint') : t('claudeChat.chromeOffHint')}
              disabled={disabled}
            >
              <Globe size={13} />
              {t('claudeChat.chrome')}
            </button>
          ) : null}
          {extraChips}
          <Dropdown
            value={model}
            options={modelOptions}
            onChange={onModelChange}
            ariaLabel={t('claudeChat.model')}
            title={t('claudeChat.model')}
            rootClassName={styles.chipRoot}
            className={styles.chip}
            displayValue={
              <span className={styles.modelChip}>
                {currentModel?.displayName.replace(/\s*\(.*\)$/, '') ?? model}
                {effortKey ? <span className={styles.modelEffort}>{t(effortKey)}</span> : null}
              </span>
            }
            disabled={disabled}
          />
        </div>
        <div className={styles.composerRight}>
          <span className={styles.modeAnchor}>
            <button
              type="button"
              className={styles.modeButton}
              aria-expanded={modeOpen}
              title={t('claudeChat.modeTitle')}
              onClick={() => setModeOpen(!modeOpen)}
              disabled={disabled}
            >
              <ModeIcon size={13} />
              {t(MODE_LABELS[current])}
              <ChevronDown size={12} />
            </button>
            <ModeMenu
              open={modeOpen}
              onClose={() => setModeOpen(false)}
              modes={modes}
              mode={current}
              onModeChange={onModeChange}
              effortLevels={effortLevels}
              effort={effectiveEffort}
              onEffortChange={onEffortChange}
            />
          </span>
          {busy ? (
            <button
              type="button"
              className={styles.stopButton}
              onClick={onStop}
              title={t('claudeChat.stop')}
              aria-label={t('claudeChat.stop')}
            >
              <Square size={11} fill="currentColor" />
            </button>
          ) : null}
          <button
            type="button"
            className={styles.sendButton}
            onClick={submit}
            disabled={disabled || (!text.trim() && images.length === 0)}
            title={t('claudeChat.send')}
            aria-label={t('claudeChat.send')}
          >
            <ArrowUp size={15} />
          </button>
        </div>
      </div>
    </div>
  )
})
