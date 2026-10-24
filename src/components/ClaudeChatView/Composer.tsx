import {
  ArrowUp,
  FileCheck2,
  Hand,
  ListChecks,
  Paperclip,
  ShieldOff,
  Slash,
  Square,
  X,
  Zap,
} from 'lucide-react'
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
import { type MessageKey, useT } from '../../lib/i18n'
import { Dropdown } from '../ui/Dropdown'
import styles from './ClaudeChatView.module.css'
import { formatTokens } from './toolSummary'

const IMAGE_LIMIT_BYTES = 5 * 1024 * 1024
const MENU_LIMIT = 8

const MODE_ICONS = {
  default: Hand,
  acceptEdits: FileCheck2,
  plan: ListChecks,
  auto: Zap,
  bypassPermissions: ShieldOff,
} as const

export type ComposerMode = keyof typeof MODE_ICONS

const MODE_LABELS: Record<ComposerMode, MessageKey> = {
  default: 'claudeChat.mode.default',
  acceptEdits: 'claudeChat.mode.acceptEdits',
  plan: 'claudeChat.mode.plan',
  auto: 'claudeChat.mode.auto',
  bypassPermissions: 'claudeChat.mode.bypassPermissions',
}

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
  commands: ChatCommand[]
  contextTokens: number
  focusToken: number
  onSend: (text: string, images: ChatImage[]) => void
  onStop: () => void
  onModelChange: (model: string) => void
  onModeChange: (mode: string) => void
}

export const Composer = memo(function Composer({
  busy,
  disabled,
  models,
  model,
  mode,
  modes,
  commands,
  contextTokens,
  focusToken,
  onSend,
  onStop,
  onModelChange,
  onModeChange,
}: Props) {
  const t = useT()
  const [text, setText] = useState('')
  const [images, setImages] = useState<ChatImage[]>([])
  const [menuIndex, setMenuIndex] = useState(0)
  const [menuDismissed, setMenuDismissed] = useState(false)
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
    const index = modes.indexOf(mode as ComposerMode)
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

  const ModeIcon =
    MODE_ICONS[(mode as ComposerMode) in MODE_ICONS ? (mode as ComposerMode) : 'default']
  const modeLabel = t(
    MODE_LABELS[(mode as ComposerMode) in MODE_LABELS ? (mode as ComposerMode) : 'default'],
  )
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
  const currentModel = models.find((m) => m.value === model)

  return (
    <div className={styles.composer} data-mode={mode}>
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
        placeholder={busy ? t('claudeChat.placeholderBusy') : t('claudeChat.placeholder')}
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
            onClick={() => {
              setText((current) => (current.startsWith('/') ? current : `/${current}`))
              setMenuDismissed(false)
              areaRef.current?.focus()
            }}
            title={t('claudeChat.commands')}
            aria-label={t('claudeChat.commands')}
            disabled={disabled || commands.length === 0}
          >
            <Slash size={14} />
          </button>
          <Dropdown
            value={model}
            options={modelOptions}
            onChange={onModelChange}
            ariaLabel={t('claudeChat.model')}
            title={t('claudeChat.model')}
            rootClassName={styles.chipRoot}
            className={styles.chip}
            displayValue={currentModel?.displayName.replace(/\s*\(.*\)$/, '') ?? model}
            disabled={disabled}
          />
        </div>
        <div className={styles.composerRight}>
          {contextTokens > 0 ? (
            <span className={styles.contextMeter} title={t('claudeChat.contextTitle')}>
              {t('claudeChat.context', { tokens: formatTokens(contextTokens) })}
            </span>
          ) : null}
          <Dropdown
            value={mode}
            options={modes.map((value) => {
              const Icon = MODE_ICONS[value]
              return {
                value,
                label: (
                  <span className={styles.modeOption}>
                    <Icon size={13} />
                    {t(MODE_LABELS[value])}
                  </span>
                ),
              }
            })}
            onChange={onModeChange}
            ariaLabel={t('claudeChat.modeTitle')}
            title={t('claudeChat.modeTitle')}
            rootClassName={styles.chipRoot}
            className={`${styles.chip} ${styles.modeChip}`}
            displayValue={
              <span className={styles.modeOption}>
                <ModeIcon size={13} />
                {modeLabel}
              </span>
            }
            disabled={disabled}
          />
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
