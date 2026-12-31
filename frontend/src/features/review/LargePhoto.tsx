import { useEffect, useState } from 'react'
import { apiUrl } from '../../shared/api/client'
import type { Image } from '../../types/api'
import { thumbUrl } from './photo'

/** The small copy at once and the original as soon as it is there. `rest`: how long to wait before
    asking for it, so that going through the photos does not load every original; Infinity while
    the photo is not on screen.
    Give it a key: another photo starts anew. */
export default function LargePhoto({ img, rest = 0 }: { img: Image; rest?: number }) {
  const [original, setOriginal] = useState<'later' | 'loading' | 'shown' | 'failed'>(rest ? 'later' : 'loading')
  useEffect(() => {
    if (!rest || rest === Infinity) return
    const timer = setTimeout(() => setOriginal('loading'), rest)
    return () => clearTimeout(timer)
  }, [rest])
  const shown = original === 'shown'
  return (
    <>
      {!shown && <img className="fm-picture" src={thumbUrl(img)} alt={img.filename} />}
      {(original === 'loading' || shown) && (
        <img
          className="fm-picture"
          data-testid="original"
          src={apiUrl(`/images/${img.id}/file`)}
          alt={shown ? img.filename : ''}
          hidden={!shown}
          onLoad={() => setOriginal('shown')}
          onError={() => setOriginal('failed')}
        />
      )}
      {original === 'failed' && !rest && (
        <p>
          The original cannot be shown, so this is the small copy. The file may be a format a browser
          cannot read, or its drive may be disconnected.
        </p>
      )}
    </>
  )
}
