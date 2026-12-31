import { useCallback, useEffect, useMemo, useState } from 'react'
import Button from '../../shared/components/Button'
import EmptyState from '../../shared/components/EmptyState'
import ReadError from '../../shared/components/ReadError'
import { getUrlParam, setUrlParam } from '../../shared/hooks/useUrlState'
import { ScreenLoading } from '../../shared/navigation/ScreenLoading'
import { useMapStore } from '../../shared/stores/mapStore'
import { countOf } from '../../shared/utils/count'
import type { Image } from '../../types/api'
import { byTime, captionsById, FLAG_BADGE } from './photo'
import PhotoGrid from './PhotoGrid'
import PhotoPanel from './PhotoPanel'
import PhotoViewer from './PhotoViewer'
import { runSummary } from './runSelection'
import { choose, chooseAll, clear, inView, START } from './selection'
import { useImages } from './useImages'
import { usePhotoEdits, useTicks } from './usePhotoEdits'

/* As in index.css: panels go below the picture, and a photo opens as its own page. */
const onPhone = () => !!globalThis.matchMedia?.('(max-width: 820px)').matches

const byError = (a: Image, b: Image) => (a.colmap_error_px ?? Infinity) - (b.colmap_error_px ?? Infinity) || byTime(a, b)

/** A photo opened on a phone is a step of its own, so the phone's Back leads to the photos. */
function usePhotoPage(onBack: () => void) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const onPop = () => {
      setOpen(false)
      onBack()
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [onBack])
  // What had the focus is no longer shown.
  useEffect(() => {
    if (!open) return
    document.querySelector<HTMLElement>('.fm-photo-back')?.focus()
    return () => document.querySelector<HTMLElement>('.fm-photo[tabindex="0"]')?.focus()
  }, [open])
  return {
    open,
    show: () => {
      window.history.pushState({ photo: true }, '')
      setOpen(true)
    },
    back: () => window.history.back(),
  }
}

function Frames({ sessionId, photos, ticks }: { sessionId: number; photos: Image[]; ticks: ReturnType<typeof useTicks> }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const edits = usePhotoEdits(sessionId)
  // The photo chosen on the map, once: it is selected here, and no filter may hide it.
  const [asked] = useState(() => photos.find((p) => p.id === useMapStore.getState().targetPhotoId)?.id)
  useEffect(() => useMapStore.getState().setTargetPhotoId(null), [])
  const [flag, setFlag] = useState(() => (asked ? null : getUrlParam('flag')))
  const [sort, setSort] = useState(() => (getUrlParam('sort') === 'reproj' ? 'reproj' : 'time'))
  const [selection, setSelection] = useState(() => (asked ? choose(START, [asked], asked) : START))
  const [selecting, setSelecting] = useState(false)
  const [full, setFull] = useState<number | null>(null)
  const page = usePhotoPage(useCallback(() => setFull(null), []))

  // The filters are part of the address (?view=frames&flag=blurry&sort=reproj).
  useEffect(() => setUrlParam('flag', flag), [flag])
  useEffect(() => setUrlParam('sort', sort === 'reproj' ? sort : null), [sort])

  const captions = useMemo(() => captionsById(photos), [photos])
  const shown = useMemo(
    () => photos.filter((p) => !flag || p.flag === flag).sort(sort === 'reproj' ? byError : byTime),
    [photos, flag, sort],
  )
  const order = shown.map((p) => p.id)
  const { ids, current } = inView(selection, order)
  const chosen = new Set(ids)
  const selected = shown.filter((p) => chosen.has(p.id))
  const ticked = new Set(ticks.ticked)

  const count = (value: string) => photos.filter((p) => p.flag === value).length
  const filters = Object.entries(FLAG_BADGE)
    .map(([value, { label }]) => ({ value, label, n: count(value) }))
    // Photos that could not be checked are rare.
    .filter(({ value, n }) => value !== 'unscored' || n > 0 || flag === value)

  const what = (some: Image[]) => (some.length === 1 ? captions.get(some[0]!.id)! : countOf(some.length, 'photo'))
  function mark(some: Image[], usable: boolean) {
    const others = some.filter((p) => !!p.usable !== usable)
    edits.edit(others, { usable }, `Now ${usable ? 'used' : 'skipped'}`, what(others))
  }
  function setFlagOf(some: Image[], value: string) {
    const others = some.filter((p) => p.flag !== value)
    edits.edit(others, { flag: value as Image['flag'] }, `Now flagged ${FLAG_BADGE[value]!.label}`, what(others))
  }
  function tick(on: boolean) {
    const before = ticks.ticked!
    const others = selected.filter((p) => ticked.has(p.id) !== on)
    if (!others.length) return
    const changed = new Set(others.map((p) => p.id))
    const after = on ? [...before, ...changed] : before.filter((id) => !changed.has(id))
    edits.make(
      `${on ? 'Now ticked' : 'No longer ticked'}: ${what(others)}.`,
      (onError) => ticks.save(after, onError),
      (onError) => ticks.save(before, onError),
    )
  }
  const pick = (id: number, how: 'one' | 'range' | 'toggle' = 'one') => setSelection((s) => choose(s, order, id, how))
  const all = () => setSelection((s) => chooseAll(s, order, order))
  const usable = () => setSelection((s) => chooseAll(s, order, shown.filter((p) => p.usable).map((p) => p.id)))
  const none = () => setSelection(clear)

  const filter = (value: string | null, label: string, n: number) => (
    <button key={label} type="button" className="fm-option" aria-pressed={flag === value} data-none={n ? undefined : ''} onClick={() => setFlag(value)}>
      {label} {n}
    </button>
  )

  return (
    <div className="fm-frames" data-photo={page.open || undefined} data-selecting={selecting || undefined}>
      <h1 className="sr-only">Frames</h1>
      <div className="fm-toolbar">
        <div className="fm-filter" role="group" aria-label="Show">
          {filter(null, 'All', photos.length)}
          {filters.map(({ value, label, n }) => filter(value, label, n))}
          <Button
            variant="ghost"
            className="fm-select-many"
            aria-pressed={selecting}
            onClick={() => {
              setSelecting(!selecting)
              if (selecting) setSelection(START)
              else none()
            }}
          >
            {selecting ? 'Done' : 'Select'}
          </Button>
        </div>
        <p className="fm-muted">{runSummary(photos, ticked)}</p>
        <div className="fm-tools">
          <label>
            <span className="fm-muted">Sort by</span>
            <select value={sort} onChange={(e) => setSort(e.target.value)}>
              <option value="time">Time taken</option>
              <option value="reproj">Reprojection error</option>
            </select>
          </label>
          <Button variant="quiet" onClick={() => setRequestedTab('gps-sync')}>GPS Sync</Button>
        </div>
      </div>
      {ticks.error && <p role="alert" className="fm-error">{`The ticks were not saved. ${ticks.error.message}`}</p>}
      <div className="fm-split">
        <div className="fm-photos-side">
          {shown.length === 0 && (
            <p className="fm-muted">
              No photo has this flag. <Button variant="ghost" onClick={() => setFlag(null)}>{`Show all ${photos.length}`}</Button>
            </p>
          )}
          <PhotoGrid
            photos={shown}
            captions={captions}
            selected={chosen}
            current={current}
            ticked={ticked}
            onChoose={pick}
            onPress={(id) => {
              pick(id, selecting ? 'toggle' : 'one')
              if (!selecting && onPhone()) page.show()
            }}
            onOpen={(id) => {
              // Two quick taps on a photo add it and take it away again.
              if (selecting) return
              pick(id)
              setFull(id)
            }}
            onKey={{ s: () => mark(selected, !selected.some((p) => p.usable)), a: all, u: usable, Escape: none }}
          />
        </div>
        <PhotoPanel
          sessionId={sessionId}
          shown={shown}
          selected={selected}
          current={shown.find((p) => p.id === current)}
          largeShown={!onPhone() || page.open}
          captions={captions}
          ticked={ticked}
          last={edits.last}
          onToggleLast={edits.toggle}
          onUse={(value) => mark(selected, value)}
          onFlag={(value) => setFlagOf(selected, value)}
          onTick={tick}
          onStep={pick}
          onFull={setFull}
          onBack={page.back}
          onAll={all}
          onUsable={usable}
          onClear={none}
        />
      </div>
      {full !== null && (
        <PhotoViewer
          photos={shown}
          openId={full}
          captions={captions}
          onOpen={(id) => {
            pick(id)
            setFull(id)
          }}
          onUse={(photo, value) => mark([photo], value)}
          onClose={() => setFull(null)}
        />
      )}
    </div>
  )
}

function Loaded({ sessionId }: { sessionId: number }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const { data: photos, isLoadingError } = useImages(sessionId)
  const ticks = useTicks(sessionId)
  if (isLoadingError || ticks.failed) return <ReadError what="the photos" />
  if (!photos || !ticks.ticked) return <ScreenLoading />
  if (photos.length === 0) {
    return (
      <EmptyState
        title="No photos yet"
        description="The photos of this session will be here once they are imported."
        actionLabel="Open Overview"
        onAction={() => setRequestedTab('overview')}
      />
    )
  }
  return <Frames sessionId={sessionId} photos={photos} ticks={ticks} />
}

/** Frames: the photos, and beside them the selected one with everything you can do to it. */
export default function ReviewTab() {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  if (sessionId === null) {
    return (
      <EmptyState
        title="No session selected"
        description="Choose a session to see its photos and decide which ones a run uses."
        actionLabel="Open Overview"
        onAction={() => setRequestedTab('overview')}
      />
    )
  }
  // Another session starts with nothing selected.
  return <Loaded key={sessionId} sessionId={sessionId} />
}
