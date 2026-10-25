import { useMediaSrc } from '../../lib/media'
import styles from './VideoPreview.module.css'

export function VideoPreview({ path, className }: { path: string; className?: string }) {
  const src = useMediaSrc(path)
  if (!src) return null
  return (
    <video className={`${styles.video} ${className ?? ''}`} controls preload="metadata" src={src}>
      <track kind="captions" />
    </video>
  )
}
