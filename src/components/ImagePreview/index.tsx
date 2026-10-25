import { LocalImage } from '../ui/LocalImage'
import styles from './ImagePreview.module.css'

export function ImagePreview({ path, className }: { path: string; className?: string }) {
  return (
    <LocalImage
      path={path}
      className={`${styles.image} ${className ?? ''}`}
      alt=""
      draggable={false}
    />
  )
}
