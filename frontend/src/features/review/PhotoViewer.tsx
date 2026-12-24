import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { apiUrl } from '../../shared/api/client'
import Button from '../../shared/components/Button'
import type { Image } from '../../types/api'
import { ReconstructionTick, UsableButton } from './PhotoControls'
import { FLAG_BADGE, thumbUrl } from './photo'
import { runUse } from './runSelection'

const picture: CSSProperties = { width: '100%', height: '60vh', objectFit: 'contain' }

/** The thumbnail until the original has loaded, and for good if it cannot be shown. */
function Picture({ img }: { img: Image }) {
  const [original, setOriginal] = useState<'loading' | 'shown' | 'failed'>('loading')
  const shown = original === 'shown'
  return (
    <div style={{ background: 'var(--surface-2)' }}>
      {!shown && <img src={thumbUrl(img)} alt={img.filename} style={picture} />}
      {original !== 'failed' && (
        <img
          data-testid="original"
          src={apiUrl(`/images/${img.id}/file`)}
          alt={shown ? img.filename : ''}
          onLoad={() => setOriginal('shown')}
          onError={() => setOriginal('failed')}
          style={shown ? picture : { display: 'none' }}
        />
      )}
      {original === 'failed' && (
        <p className="text-xs p-2" style={{ color: 'var(--text-muted)', margin: 0 }}>
          The original cannot be shown, so this is the thumbnail. The file may be a format a browser
          cannot read, or its drive may be disconnected.
        </p>
      )}
    </div>
  )
}

function scores(img: Image): string {
  return [
    img.sharpness_score != null && `Sharpness ${img.sharpness_score.toFixed(0)}`,
    img.brightness_score != null && `Brightness ${img.brightness_score.toFixed(0)}`,
    img.colmap_error_px != null && `Reprojection ${img.colmap_error_px.toFixed(1)} px`,
  ]
    .filter(Boolean)
    .join(' · ')
}

interface Props {
  /** The photos as currently filtered and sorted. */
  photos: Image[]
  openId: number
  sessionId: number
  ticked: ReadonlySet<number>
  onOpen: (id: number) => void
  onSelect: (id: number, selected: boolean) => void
  onClose: () => void
}

export default function PhotoViewer({ photos, openId, sessionId, ticked, onOpen, onSelect, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const index = photos.findIndex((p) => p.id === openId)
  const img = photos[index]
  const previous = photos[index - 1]
  const next = photos[index + 1]

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal()
  }, [])

  // On the window: a button that is busy drops focus to the page, outside the dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.key === 'ArrowLeft' ? previous : e.key === 'ArrowRight' ? next : undefined
      if (target) onOpen(target.id)
      else if (e.key === 'Escape') onClose()
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  if (!img) return null
  const use = runUse(img, ticked)

  return (
    <dialog
      ref={dialog}
      aria-label={img.filename}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      style={{
        margin: 'auto', padding: 12, overflowY: 'auto',
        width: 'min(960px, calc(100vw - 16px))', maxHeight: 'calc(100dvh - 16px)',
        background: 'var(--surface)', color: 'var(--text)',
        border: '1px solid var(--border-strong)', borderRadius: 'var(--edge)',
      }}
    >
      <div className="flex items-center justify-between gap-3 mb-2">
        <h2 className="text-sm font-semibold truncate" style={{ margin: 0, minWidth: 0 }}>{img.filename}</h2>
        <Button variant="ghost" size="sm" onClick={onClose}>Close</Button>
      </div>
      <Picture key={img.id} img={img} />
      <div className="flex flex-wrap items-center gap-3 mt-2 text-xs" style={{ color: 'var(--text-muted)' }}>
        <span>Flag: <strong>{FLAG_BADGE[img.flag ?? '']?.label ?? img.flag ?? 'Unknown'}</strong></span>
        <span>{scores(img)}</span>
      </div>
      <p className="text-xs mt-2" style={{ margin: '8px 0 0' }}>
        {use.used ? 'A run will use this photo.' : `A run will not use this photo: ${use.reason}.`}
      </p>
      <div className="flex flex-wrap items-center gap-3 mt-2">
        <UsableButton img={img} sessionId={sessionId} style={{ padding: '5px 14px' }} />
        <ReconstructionTick checked={ticked.has(img.id)} onChange={(checked) => onSelect(img.id, checked)} />
        <span className="flex gap-2" style={{ marginLeft: 'auto' }}>
          {/* aria-disabled, so the button keeps focus at either end of the list. */}
          <Button variant="ghost" size="sm" aria-disabled={!previous} onClick={() => previous && onOpen(previous.id)}>
            Previous photo
          </Button>
          <Button variant="ghost" size="sm" aria-disabled={!next} onClick={() => next && onOpen(next.id)}>
            Next photo
          </Button>
        </span>
      </div>
    </dialog>
  )
}
