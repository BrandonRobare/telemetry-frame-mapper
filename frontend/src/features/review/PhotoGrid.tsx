import { memo, useEffect, useRef, type KeyboardEvent, type MouseEvent } from 'react'
import Picture from '../../shared/components/Picture'
import type { Image } from '../../types/api'
import { skipReason } from './photo'

export type How = 'one' | 'range' | 'toggle'

interface TileProps {
  img: Image
  caption: string
  selected: boolean
  ticked: boolean
  /** The one the Tab key stops at. */
  stop: boolean
}

const Tile = memo(function Tile({ img, caption, selected, ticked, stop }: TileProps) {
  const skipped = skipReason(img)
  const words = [img.filename, skipped?.toLowerCase(), ticked && 'ticked for reconstruction'].filter(Boolean).join(', ')
  return (
    <li
      role="option"
      className="fm-photo"
      data-id={img.id}
      data-skipped={skipped ? '' : undefined}
      aria-selected={selected}
      aria-label={words}
      title={img.filename}
      tabIndex={stop ? 0 : -1}
    >
      <span className={`fm-photo-picture ${selected ? 'fm-marked' : ''}`}>
        <Picture src={img.thumb_path && `/images/${img.id}/thumb`} alt="" />
        {skipped && (
          <svg viewBox="0 0 4 3" preserveAspectRatio="none" aria-hidden="true">
            <path d="M0 3 4 0" vectorEffect="non-scaling-stroke" />
          </svg>
        )}
      </span>
      <span className="fm-photo-caption">
        <span className="fm-number">{caption}</span>
        {(skipped || ticked) && <span>{skipped ?? 'Ticked'}</span>}
      </span>
    </li>
  )
})

/** The photo an arrow key leads to. Rows are as long as the window makes them. */
function neighbour(list: HTMLElement, from: HTMLElement, key: string): HTMLElement | undefined {
  const tiles = [...list.children] as HTMLElement[]
  const at = tiles.indexOf(from)
  const perRow = tiles.findIndex((tile) => tile.offsetTop > tiles[0]!.offsetTop)
  const row = perRow === -1 ? tiles.length : perRow
  switch (key) {
    case 'ArrowLeft': return tiles[at - 1]
    case 'ArrowRight': return tiles[at + 1]
    case 'ArrowUp': return tiles[at - row]
    // From the last row but one to a shorter last row.
    case 'ArrowDown': return tiles[at + row] ?? (Math.floor(at / row) < Math.floor((tiles.length - 1) / row) ? tiles.at(-1) : undefined)
    case 'Home': return tiles[0]
    case 'End': return tiles.at(-1)
    default: return undefined
  }
}

interface Props {
  photos: Image[]
  captions: Map<number, string>
  selected: ReadonlySet<number>
  current: number | null
  ticked: ReadonlySet<number>
  onChoose: (id: number, how: How) => void
  /** A click or a tap without a key held down. */
  onPress: (id: number) => void
  onOpen: (id: number) => void
  /** S, A, U and Escape. */
  onKey: Record<'s' | 'a' | 'u' | 'Escape', () => void>
}

/** The photos. The whole grid is one stop for the Tab key. */
export default function PhotoGrid({ photos, captions, selected, current, ticked, onChoose, onPress, onOpen, onKey }: Props) {
  const list = useRef<HTMLUListElement>(null)

  useEffect(() => {
    const tile = list.current?.querySelector<HTMLElement>(`[data-id="${current}"]`)
    if (!tile) return
    // The keyboard goes along; the arrows beside the large photo only keep it in view.
    if (list.current!.contains(document.activeElement)) tile.focus()
    else tile.scrollIntoView?.({ block: 'nearest' })
  }, [current])

  const idAt = (target: EventTarget) => {
    const tile = (target as HTMLElement).closest<HTMLElement>('[data-id]')
    return tile && Number(tile.dataset.id)
  }

  function onClick(e: MouseEvent) {
    const id = idAt(e.target)
    if (id === null) return
    if (e.shiftKey) onChoose(id, 'range')
    else if (e.metaKey || e.ctrlKey) onChoose(id, 'toggle')
    else onPress(id)
  }

  function onKeyDown(e: KeyboardEvent) {
    const tile = (e.target as HTMLElement).closest<HTMLElement>('[data-id]')
    if (!tile || e.metaKey || e.ctrlKey || e.altKey) return
    const id = Number(tile.dataset.id)
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key
    if (key === 'Enter') onOpen(id)
    else if (key === ' ') onChoose(id, 'toggle')
    else if (key in onKey) onKey[key as keyof typeof onKey]()
    else if (/^(Arrow|Home$|End$)/.test(key)) {
      const next = neighbour(list.current!, tile, key)
      if (next) onChoose(Number(next.dataset.id), e.shiftKey ? 'range' : 'one')
    } else return
    e.preventDefault()
  }

  return (
    <ul
      ref={list}
      role="listbox"
      aria-label="Photos"
      aria-multiselectable
      className="fm-photos"
      onClick={onClick}
      onDoubleClick={(e) => {
        const id = idAt(e.target)
        if (id !== null && !e.shiftKey && !e.metaKey && !e.ctrlKey) onOpen(id)
      }}
      onKeyDown={onKeyDown}
    >
      {photos.map((img) => (
        <Tile
          key={img.id}
          img={img}
          caption={captions.get(img.id) ?? img.filename}
          selected={selected.has(img.id)}
          ticked={ticked.has(img.id)}
          stop={img.id === current}
        />
      ))}
    </ul>
  )
}
