import { Check, Copy } from 'lucide-react'
import { memo, type ReactNode, useState } from 'react'
import type { Components } from 'react-markdown'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { useT } from '../../lib/i18n'
import { openInBrowser } from '../../lib/tauri'
import styles from './ClaudeChatView.module.css'

function nodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join('')
  if (node && typeof node === 'object' && 'props' in node) {
    return nodeText((node as { props: { children?: ReactNode } }).props.children)
  }
  return ''
}

export function CopyButton({ text, className }: { text: string; className?: string }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className={`${styles.iconButton} ${className ?? ''}`}
      title={copied ? t('claudeChat.copied') : t('claudeChat.copy')}
      aria-label={copied ? t('claudeChat.copied') : t('claudeChat.copy')}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true)
          window.setTimeout(() => setCopied(false), 1400)
        })
      }}
    >
      {copied ? <Check size={12} /> : <Copy size={12} />}
    </button>
  )
}

const components: Components = {
  a({ href, children }) {
    const external = Boolean(href && /^https?:\/\//i.test(href))
    return (
      <a
        href={href}
        className={styles.link}
        onClick={(event) => {
          event.preventDefault()
          if (external && href) void openInBrowser(href)
        }}
      >
        {children}
      </a>
    )
  },
  // Model output is untrusted: a remote image would load on render and could track the reader.
  img({ alt, src }) {
    return <span className={styles.imagePlaceholder}>{alt || src}</span>
  },
  pre({ children }) {
    const child = Array.isArray(children) ? children[0] : children
    const className =
      child && typeof child === 'object' && 'props' in child
        ? String((child as { props: { className?: string } }).props.className ?? '')
        : ''
    const language = /language-([\w+-]+)/.exec(className)?.[1] ?? ''
    const code = nodeText(children).replace(/\n$/, '')
    return (
      <div className={styles.codeBlock}>
        <div className={styles.codeHeader}>
          <span>{language}</span>
          <CopyButton text={code} />
        </div>
        <pre>{children}</pre>
      </div>
    )
  },
}

export const ChatMarkdown = memo(function ChatMarkdown({ content }: { content: string }) {
  return (
    <div className={styles.markdown}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {content}
      </ReactMarkdown>
    </div>
  )
})
