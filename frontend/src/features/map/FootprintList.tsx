import { useState } from 'react'
import { Button } from '../../shared/components/Button'
import type { Footprint } from '../../types/api'
import { useImages } from '../review/useImages'

const PAGE = 25

/** The footprints as buttons, one page at a time: a survey has thousands. */
export default function FootprintList({ sessionId, footprints, selected, onSelect }: {
  sessionId: number
  footprints: Footprint[]
  selected: number | null
  onSelect: (id: number) => void
}) {
  const { data: images } = useImages(sessionId)
  const names = new Map(Array.isArray(images) ? images.map((image) => [image.id, image.filename]) : [])
  const [page, setPage] = useState(0)
  // Choosing one on the map turns to its page.
  const [seen, setSeen] = useState<number | null>(null)
  if (selected !== seen) {
    setSeen(selected)
    const index = footprints.findIndex((fp) => fp.id === selected)
    if (index >= 0) setPage(Math.floor(index / PAGE))
  }
  const start = Math.min(page, Math.floor((footprints.length - 1) / PAGE)) * PAGE
  const shown = footprints.slice(start, start + PAGE)

  return (
    <div className="px-3 py-2" style={{ borderBottom: '1px solid var(--border)' }}>
      <div className="text-xs uppercase tracking-wide mb-2" style={{ color: 'var(--text-muted)' }}>Footprints</div>
      <ul aria-label="Footprints" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {shown.map((fp) => (
          <li key={fp.id}>
            <button
              type="button"
              className="text-xs cursor-pointer"
              aria-pressed={fp.id === selected}
              onClick={() => onSelect(fp.id)}
              style={{
                width: '100%', textAlign: 'left', padding: '2px 4px', overflowWrap: 'anywhere', fontFamily: 'inherit',
                border: `1px solid ${fp.id === selected ? 'var(--accent)' : 'transparent'}`,
                background: fp.id === selected ? 'var(--accent-soft)' : 'transparent', color: 'var(--text)',
              }}
            >
              {names.get(fp.image_id) ?? `Photo #${fp.image_id}`}
            </button>
          </li>
        ))}
      </ul>
      {footprints.length > PAGE && (
        <div className="flex items-center justify-between gap-1 mt-1">
          <Button variant="ghost" size="sm" aria-label="Previous footprints" disabled={start === 0} onClick={() => setPage(start / PAGE - 1)}>‹</Button>
          <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
            {start + 1} to {start + shown.length} of {footprints.length}
          </span>
          <Button variant="ghost" size="sm" aria-label="Next footprints" disabled={start + PAGE >= footprints.length} onClick={() => setPage(start / PAGE + 1)}>›</Button>
        </div>
      )}
    </div>
  )
}
