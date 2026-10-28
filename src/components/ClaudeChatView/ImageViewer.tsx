import { ChevronLeft, ChevronRight, X } from 'lucide-react'
import { useContext, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'

import type { ChatImage } from '../../lib/claudeChat/protocol'
import { useT } from '../../lib/i18n'
import { imageSrc, OpenImageContext } from './chatImages'
import styles from './ClaudeChatView.module.css'

/** A row of clickable thumbnails. */
export function ImageStrip({ images, className }: { images: ChatImage[]; className?: string }) {
  const t = useT()
  const open = useContext(OpenImageContext)
  if (!images.length) return null
  return (
    <div className={className ?? styles.imageStrip}>
      {images.map((image, index) => (
        <button
          key={index}
          type="button"
          className={styles.imageThumb}
          onClick={(event) => {
            event.stopPropagation()
            open(image)
          }}
          title={t('claudeChat.imageOpen')}
          aria-label={t('claudeChat.imageOpen')}
        >
          <img src={imageSrc(image)} alt="" loading="lazy" decoding="async" />
        </button>
      ))}
    </div>
  )
}

/** Full-window view of one image with paging through the rest; Esc closes, ← → page. */
export function ImageViewer({
  images,
  index,
  onIndexChange,
  onClose,
}: {
  images: ChatImage[]
  index: number
  onIndexChange: (index: number) => void
  onClose: () => void
}) {
  const t = useT()
  const [actual, setActual] = useState(false)
  const image = images[index]
  const count = images.length

  useEffect(() => setActual(false), [index])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
      else if (event.key === 'ArrowLeft' && index > 0) onIndexChange(index - 1)
      else if (event.key === 'ArrowRight' && index < count - 1) onIndexChange(index + 1)
      else return
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [count, index, onClose, onIndexChange])

  if (!image) return null
  return createPortal(
    <div
      className={styles.viewer}
      role="dialog"
      aria-modal="true"
      aria-label={t('claudeChat.imageViewer')}
      onClick={onClose}
    >
      <div className={styles.viewerBar} onClick={(event) => event.stopPropagation()}>
        <span className={styles.viewerCount}>
          {t('claudeChat.imageCount', { index: index + 1, total: count })}
        </span>
        <span className={styles.viewerHint}>
          {actual ? t('claudeChat.imageFit') : t('claudeChat.imageActual')}
        </span>
        <button
          type="button"
          className={styles.viewerButton}
          onClick={onClose}
          aria-label={t('claudeChat.imageClose')}
          title={t('claudeChat.imageClose')}
        >
          <X size={16} />
        </button>
      </div>
      <div className={styles.viewerStage} data-actual={actual}>
        <img
          src={imageSrc(image)}
          alt=""
          className={styles.viewerImage}
          data-actual={actual}
          onClick={(event) => {
            event.stopPropagation()
            setActual(!actual)
          }}
        />
      </div>
      {index > 0 ? (
        <button
          type="button"
          className={styles.viewerNav}
          data-side="prev"
          onClick={(event) => {
            event.stopPropagation()
            onIndexChange(index - 1)
          }}
          aria-label={t('claudeChat.imagePrevious')}
        >
          <ChevronLeft size={20} />
        </button>
      ) : null}
      {index < count - 1 ? (
        <button
          type="button"
          className={styles.viewerNav}
          data-side="next"
          onClick={(event) => {
            event.stopPropagation()
            onIndexChange(index + 1)
          }}
          aria-label={t('claudeChat.imageNext')}
        >
          <ChevronRight size={20} />
        </button>
      ) : null}
    </div>,
    document.body,
  )
}
