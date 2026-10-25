import { ArrowUp, ChevronDown, Network, Paperclip, Slash, Square, X } from 'lucide-react'
import {
  type ClipboardEvent,
  type KeyboardEvent,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import type { ChatCommand, ChatImage, ChatModel } from '../../lib/claudeChat/protocol'
import { useT } from '../../lib/i18n'
import { Dropdown } from '../ui/Dropdown'
import { CommandPalette, ContextRing, ModeMenu, type PaletteSection } from './ChatMenus'
import { asMode, type ComposerMode, effortLabelKey, MODE_ICONS, MODE_LABELS } from './chatModes'
import styles from './ClaudeChatView.module.css'

export type { ComposerMode } from './chatModes'

const IMAGE_LIMIT_BYTES = 5 * 1024 * 1024
const MENU_LIMIT = 8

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
  paletteSections,
  onSend,
  onStop,
  onModelChange,
  onModeChange,
  onEffortChange,
  onCompact,
  agentName,
  master,
}: Props) {
  const t = useT()
  const [text, setText] = useState('')
  const [images, setImages] = useState<ChatImage[]>([])
  const [menuIndex, setMenuIndex] = useState(0)
  const [menuDismissed, setMenuDismissed] = useState(false)
  const [modeOpen, setModeOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const areaRef = useRef<HTMLTextAreaElement | null>(null)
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

  const slashQuery = /^\/(\S*)$/.exec(text)?.[1]
  const matches = useMemo(() => {
    if (slashQuery === undefined) return []
    const query = slashQuery.toLowerCase()
    return commands
      .filter((command) => command.name.toLowerCase().includes(query))
      .sort(
        (a, b) =>
          Number(!a.name.toLowerCase().startsWith(query)) -
          Number(!b.name.toLowerCase().startsWith(query)),
      )
      .slice(0, MENU_LIMIT)
  }, [commands, slashQuery])
  const menuOpen = matches.length > 0 && !menuDismissed

  useEffect(() => {
    setMenuIndex(0)
  }, [slashQuery])

  const insertText = (value: string) => {
    setText((current) =>
      current && !current.endsWith(' ') ? `${current} ${value}` : `${current}${value}`,
    )
    setMenuDismissed(false)
    window.requestAnimationFrame(() => areaRef.current?.focus())
  }

  const submit = () => {
    if (disabled || (!text.trim() && images.length === 0)) return
    onSend(text, images)
    setText('')
    setImages([])
  }

  const pickCommand = (command: ChatCommand) => {
    setText(`/${command.name} `)
    setMenuDismissed(true)
    areaRef.current?.focus()
  }

  const cycleMode = () => {
    const index = modes.indexOf(asMode(mode))
    onModeChange(modes[(index + 1) % modes.length])
  }

  const addFiles = async (files: Iterable<File>) => {
    const read = await Promise.all(Array.from(files).map(readImage))
    const valid = read.filter((image): image is ChatImage => image !== null)
    if (valid.length) setImages((current) => [...current, ...valid])
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return
    if (menuOpen) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const step = event.key === 'ArrowDown' ? 1 : -1
        setMenuIndex((index) => (index + step + matches.length) % matches.length)
        return
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
        event.preventDefault()
        pickCommand(matches[menuIndex] ?? matches[0])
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
          run: () => fileRef.current?.click(),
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
    <div className={styles.composer} data-mode={current}>
      {menuOpen ? (
        <ul className={styles.commandMenu} role="listbox" aria-label={t('claudeChat.commands')}>
          {matches.map((command, index) => (
            <li key={command.name}>
              <button
                type="button"
                role="option"
                aria-selected={index === menuIndex}
                className={styles.commandItem}
                onMouseDown={(event) => event.preventDefault()}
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
            <div key={index} className={styles.attachment}>
              <img src={`data:${image.mediaType};base64,${image.data}`} alt="" />
              <button
                type="button"
                className={styles.attachmentRemove}
                aria-label={t('claudeChat.removeImage')}
                title={t('claudeChat.removeImage')}
                onClick={() => setImages(images.filter((_, i) => i !== index))}
              >
                <X size={10} />
              </button>
            </div>
          ))}
        </div>
      ) : null}

      <textarea
        ref={areaRef}
        data-chat-input
        className={styles.input}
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
          setMenuDismissed(false)
        }}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        spellCheck
      />

      <div className={styles.composerBar}>
        <div className={styles.composerLeft}>
          <button
            type="button"
            className={styles.iconButton}
            onClick={() => fileRef.current?.click()}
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
