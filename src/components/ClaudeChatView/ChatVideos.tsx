import { FolderOpen, MessageSquarePlus } from 'lucide-react'
import { memo, useContext, useEffect, useMemo, useRef, useState } from 'react'

import { baseName, formatTimestamp, videoPathsIn } from '../../lib/claudeChat/chatMedia'
import { useT } from '../../lib/i18n'
import { allowMediaFile, mediaUrl } from '../../lib/media'
import { mediaReveal } from '../../lib/tauri'
import { ChatMediaContext } from './chatMediaContext'
import styles from './ClaudeChatView.module.css'

/** One local video, played in place. Renders nothing while the file does not exist (yet). */
function ChatVideo({ path }: { path: string }) {
  const t = useT()
  const { comment } = useContext(ChatMediaContext)
  const [src, setSrc] = useState<string | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const name = baseName(path)

  useEffect(() => {
    let live = true
    allowMediaFile(path)
      .then(() => {
        if (live) setSrc(mediaUrl(path))
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [path])

  if (!src) return null
  return (
    <figure className={styles.video}>
      <video
        ref={videoRef}
        className={styles.videoPlayer}
        src={src}
        controls
        preload="metadata"
        playsInline
        onError={() => setSrc(null)}
      />
      <figcaption className={styles.videoBar}>
        <span className={styles.videoName} title={path}>
          {name}
        </span>
        <button
          type="button"
          className={styles.videoAction}
          onClick={() => {
            const at = formatTimestamp(videoRef.current?.currentTime ?? 0)
            comment(`[${name} @ ${at}] `)
          }}
          title={t('claudeChat.videoCommentHint')}
        >
          <MessageSquarePlus size={13} />
          <span>{t('claudeChat.videoComment')}</span>
        </button>
        <button
          type="button"
          className={styles.videoAction}
          onClick={() => void mediaReveal(path).catch(() => undefined)}
          title={t('claudeChat.videoReveal')}
          aria-label={t('claudeChat.videoReveal')}
        >
          <FolderOpen size={13} />
        </button>
      </figcaption>
    </figure>
  )
}

/** Players for the local videos a message names: what an agent delivered or a person attached. */
export const ChatVideos = memo(function ChatVideos({ text }: { text: string }) {
  const { cwd } = useContext(ChatMediaContext)
  const paths = useMemo(() => videoPathsIn(text, cwd), [text, cwd])
  if (!paths.length) return null
  return (
    <div className={styles.videos}>
      {paths.map((path) => (
        <ChatVideo key={path} path={path} />
      ))}
    </div>
  )
})
