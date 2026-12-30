import { useState } from 'react'
import { apiUrl } from '../api/client'
import { Icon } from './Icon'

interface Props {
  /** Where the server has it. Without one, a drawing stands in its place. */
  src: string | null | undefined
  /** Shown if the first one cannot be. */
  fallback?: string | null
  /** What it shows. Empty where the words beside it say so. */
  alt: string
  className?: string
}

/** A picture of a session, a run or a photo. It is fetched once it comes into view; until then
    its place is grey. */
export function Picture({ src, fallback, alt, className = '' }: Props) {
  const [failed, setFailed] = useState<string[]>([])
  const shown = [src, fallback].find((address) => address && !failed.includes(address))
  if (!shown) {
    return (
      <span className={`fm-picture ${className}`} {...(alt && { role: 'img', 'aria-label': `${alt}: no picture` })}>
        <Icon name="grid" size={24} />
      </span>
    )
  }
  return (
    <img
      className={`fm-picture ${className}`}
      src={apiUrl(shown)}
      alt={alt}
      loading="lazy"
      decoding="async"
      onError={() => setFailed((before) => [...before, shown])}
    />
  )
}

export default Picture
