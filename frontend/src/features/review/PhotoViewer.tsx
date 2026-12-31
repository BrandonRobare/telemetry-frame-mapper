import { useEffect, useRef } from 'react'
import Button from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import type { Image } from '../../types/api'
import LargePhoto from './LargePhoto'
import UseChoice from './UseChoice'

interface Props {
  /** The photos as currently filtered and sorted. */
  photos: Image[]
  openId: number
  captions: Map<number, string>
  onOpen: (id: number) => void
  onUse: (photo: Image, usable: boolean) => void
  onClose: () => void
}

/** One photo at full size, over everything. */
export default function PhotoViewer({ photos, openId, captions, onOpen, onUse, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const index = photos.findIndex((p) => p.id === openId)
  const img = photos[index]
  const previous = photos[index - 1]
  const next = photos[index + 1]

  useEffect(() => {
    const from = document.activeElement as HTMLElement | null
    if (dialog.current && !dialog.current.open) dialog.current.showModal()
    // Back to where it was opened; among the photos that is the one looked at last.
    return () => (from?.matches('.fm-photo') ? document.querySelector<HTMLElement>('.fm-photo[tabindex="0"]') : from)?.focus()
  }, [])

  // On the window: a button that is busy drops focus to the page, outside the dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.key === 'ArrowLeft' ? previous : e.key === 'ArrowRight' ? next : undefined
      if (target) onOpen(target.id)
      else if (e.key === 'Escape') onClose()
      else if (e.key.toLowerCase() === 's' && img) onUse(img, !img.usable)
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  if (!img) return null

  return (
    <dialog
      ref={dialog}
      className="fm-window fm-full"
      data-theme="dark"
      aria-label={img.filename}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
    >
      <header>
        <h2 className="fm-number" title={img.filename}>{captions.get(img.id) ?? img.filename}</h2>
        <span className="fm-muted">{index + 1} of {photos.length}</span>
        <UseChoice photos={[img]} onUse={(usable) => onUse(img, usable)} />
        {/* aria-disabled, so the button keeps focus at either end of the list. */}
        <Button variant="quiet" className="fm-square" aria-label="Previous photo" aria-disabled={!previous} onClick={() => previous && onOpen(previous.id)}>
          <Icon name="left" />
        </Button>
        <Button variant="quiet" className="fm-square" aria-label="Next photo" aria-disabled={!next} onClick={() => next && onOpen(next.id)}>
          <Icon name="arrow" />
        </Button>
        <Button variant="quiet" className="fm-square" aria-label="Close" onClick={onClose}>
          <Icon name="close" />
        </Button>
      </header>
      <LargePhoto key={img.id} img={img} />
    </dialog>
  )
}
