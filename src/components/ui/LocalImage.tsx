import type { ImgHTMLAttributes } from 'react'

import { useMediaSrc } from '../../lib/media'

/** An `<img>` of a local file, served by the athena-media scheme once allowed. */
export function LocalImage({
  path,
  ...rest
}: { path: string } & Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'>) {
  const src = useMediaSrc(path)
  return src ? <img src={src} alt="" {...rest} /> : null
}
