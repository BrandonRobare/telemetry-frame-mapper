import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Button } from './Button'
import { Icon } from './Icon'
import { isNarrow, OverContext, useOver } from './useOver'

/** The panels on a picture, map or scene, which fills the element around them. Every screen in View
    lays them out the same way: .fm-over in index.css. */
export function Over({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = useState(false)
  const [open, setOpen] = useState<string | null>(null)

  // By its own size and not the window's: half of a window is as narrow as a phone.
  useLayoutEffect(() => {
    const measure = () => {
      const { width, height } = box.current!.getBoundingClientRect()
      // A hidden one has no size, and keeps its form.
      if (width > 0) setNarrow(isNarrow(width, height))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return // jsdom
    const watch = new ResizeObserver(measure)
    watch.observe(box.current!)
    return () => watch.disconnect()
  }, [])

  const toButton = (name: string) => box.current!.querySelector<HTMLElement>(`[data-opens="${name}"]`)?.focus()
  function close() {
    if (open) toButton(open)
    setOpen(null)
  }

  // A press on the picture closes what lies on it.
  useEffect(() => {
    const around = box.current!.parentElement!
    const press = (event: Event) => { if (!box.current!.contains(event.target as Node)) setOpen(null) }
    around.addEventListener('pointerdown', press)
    return () => around.removeEventListener('pointerdown', press)
  }, [])

  return (
    <OverContext value={{ narrow, open, setOpen, close, toButton }}>
      <div
        ref={box}
        className="fm-over"
        data-theme="dark"
        data-narrow={narrow || undefined}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && open !== null && !event.defaultPrevented) close()
        }}
      >
        {children}
      </div>
    </OverContext>
  )
}

/** The button of a panel that is not always there. `at`: where it stands in the narrow form. */
export function OpenButton({ name, at, children }: {
  name: string; at?: 'top' | 'left' | 'right'; children: ReactNode
}) {
  const { open, setOpen } = useOver()
  return (
    <Button
      variant={at ? 'ghost' : 'quiet'} className={at && 'fm-over-open'} data-at={at} data-opens={name}
      aria-expanded={open === name} onClick={() => setOpen(open === name ? null : name)}
    >
      {children}
    </Button>
  )
}

/** A panel with its title and a button to close it. */
export function OverPanel({ title, onClose, takeFocus = false, children }: {
  title: string
  onClose: () => void
  /** The button that opened it is gone. */
  takeFocus?: boolean
  children: ReactNode
}) {
  return (
    <section aria-label={title} className="fm-panel fm-sheet">
      <div className="fm-sheet-head">
        <h2>{title}</h2>
        <Button
          variant="quiet" className="fm-square" aria-label={`Close ${title}`} autoFocus={takeFocus} onClick={onClose}
        >
          <Icon name="close" />
        </Button>
      </div>
      {children}
    </section>
  )
}
