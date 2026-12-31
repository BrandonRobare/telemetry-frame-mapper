import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import Button from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import { useToast } from '../../shared/hooks/useToast'
import { countOf } from '../../shared/utils/count'
import type { Defect, DefectCategory, DefectSeverity, Image } from '../../types/api'
import { CATEGORY_LABELS, SEVERITY_LABELS } from '../session-log/defects'
import LargePhoto from './LargePhoto'
import { FLAG_BADGE } from './photo'
import { runUse } from './runSelection'
import UseChoice from './UseChoice'

const REST_MS = 300 // a photo is looked at this long before its original is loaded

/** Flags one defect on every selected photo: a button that opens a form. */
function DefectForm({ sessionId, photos }: { sessionId: number; photos: Image[] }) {
  const qc = useQueryClient()
  const addToast = useToast((s) => s.addToast)
  const [open, setOpen] = useState(false)
  const [category, setCategory] = useState<DefectCategory>('crack')
  const [severity, setSeverity] = useState<DefectSeverity | ''>('')
  const [note, setNote] = useState('')
  const save = useMutation({
    mutationFn: () => post<Defect>(`/sessions/${sessionId}/defects`, {
      category, severity: severity || null, note: note.trim() || null, image_ids: photos.map((p) => p.id),
    }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['defects', sessionId] })
      addToast(`${CATEGORY_LABELS[category]} flagged on ${countOf(photos.length, 'photo')}. It is in the log.`, 'success')
      close()
    },
  })
  function close() {
    setOpen(false)
    setNote('')
    save.reset()
  }
  if (!open) {
    return (
      <Button variant="ghost" onClick={() => setOpen(true)}>
        <Icon name="flag" size={16} />
        Flag a defect
      </Button>
    )
  }
  return (
    <form
      className="fm-defect-form"
      onSubmit={(e) => {
        e.preventDefault()
        save.mutate()
      }}
    >
      <select aria-label="Defect" autoFocus value={category} onChange={(e) => setCategory(e.target.value as DefectCategory)}>
        {Object.entries(CATEGORY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      <select aria-label="Severity" value={severity} onChange={(e) => setSeverity(e.target.value as DefectSeverity | '')}>
        <option value="">No severity</option>
        {Object.entries(SEVERITY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      <input aria-label="Note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" />
      <Button variant="ghost" type="submit" loading={save.isPending} loadingLabel="Saving…">
        {photos.length > 1 ? `Save on ${countOf(photos.length, 'photo')}` : 'Save'}
      </Button>
      <Button variant="quiet" onClick={close}>Cancel</Button>
      {save.error && <p role="alert" className="fm-error">{save.error.message}</p>}
    </form>
  )
}

interface Props {
  sessionId: number
  /** The photos in view. */
  shown: Image[]
  selected: Image[]
  current: Image | undefined
  /** On a phone the large photo is only on its own page. */
  largeShown: boolean
  captions: Map<number, string>
  ticked: ReadonlySet<number>
  /** The last change, in words, with a way back. */
  last: { message: string; undone: boolean } | null
  onToggleLast: () => void
  onUse: (usable: boolean) => void
  onFlag: (flag: string) => void
  onTick: (on: boolean) => void
  onStep: (id: number) => void
  onFull: (id: number) => void
  onBack: () => void
  onAll: () => void
  onUsable: () => void
  onClear: () => void
}

/** The photo chosen last, large, and what can be done to every selected one. */
export default function PhotoPanel(props: Props) {
  const { sessionId, shown, selected, current, largeShown, captions, ticked, last } = props
  const name = (img: Image) => captions.get(img.id) ?? img.filename
  const index = current ? shown.indexOf(current) : -1
  const previous = shown[index - 1]
  const next = shown[index + 1]
  const usable = shown.filter((p) => p.usable).length
  const many = selected.length > 1
  const chosen = countOf(selected.length, 'photo')

  const flags = new Set(selected.map((p) => p.flag ?? ''))
  const flag = flags.size === 1 ? [...flags][0]! : ''
  const tickedHere = selected.filter((p) => ticked.has(p.id)).length
  const use = selected.length === 1 ? runUse(selected[0]!, ticked) : null

  // Also with no photo left: a change can take the last one out of the filter.
  const done = last && (
    <div className="fm-done-line">
      <span role="status">{last.undone ? 'Undone.' : last.message}</span>
      <Button variant="ghost" onClick={props.onToggleLast}>{last.undone ? 'Redo' : 'Undo'}</Button>
    </div>
  )
  const back = (
    <Button variant="quiet" className="fm-photo-back" onClick={props.onBack}>
      <Icon name="left" />
      Frames
    </Button>
  )

  return (
    <aside className="fm-about fm-photo-panel" aria-label="Selected photos">
      {current && selected.length > 0 ? (
        <>
          <div className="fm-photo-large">
            <LargePhoto key={current.id} img={current} rest={largeShown ? REST_MS : Infinity} />
            <Button variant="ghost" className="fm-square" data-theme="dark" aria-label="Show full size" title="Show full size (Enter)" onClick={() => props.onFull(current.id)}>
              <Icon name="full" />
            </Button>
          </div>
          <header className="fm-photo-head">
            {back}
            <h2 title={current.filename}>
              <span className="fm-number">{name(current)}</span>{' '}
              <span className="fm-muted">
                <span>
                  {`${index + 1} of ${shown.length}`}
                  {current.timestamp && <span className="fm-photo-taken">,</span>}
                </span>{' '}
                {current.timestamp && <span className="fm-photo-taken">{`taken ${new Date(current.timestamp).toLocaleTimeString()}`}</span>}
              </span>
            </h2>
          </header>
          {/* aria-disabled, so the button keeps focus at either end of the list. */}
          <nav className="fm-photo-steps" aria-label="Other photos">
            <Button variant="quiet" aria-label="Previous photo" aria-disabled={!previous} onClick={() => previous && props.onStep(previous.id)}>
              <Icon name="left" />
              <span className="fm-number">{previous && name(previous)}</span>
            </Button>
            <Button variant="quiet" aria-label="Next photo" aria-disabled={!next} onClick={() => next && props.onStep(next.id)}>
              <span className="fm-number">{next && name(next)}</span>
              <Icon name="arrow" />
            </Button>
          </nav>

          <UseChoice photos={selected} onUse={props.onUse} />
          {done}

          <dl className="fm-numbers">
            <div>
              <dt>Sharpness</dt>
              <dd>{current.sharpness_score?.toFixed(0) ?? '–'}</dd>
            </div>
            <div>
              <dt>Brightness</dt>
              <dd>{current.brightness_score?.toFixed(0) ?? '–'}</dd>
            </div>
            <div title="How far the solved position of a point lies from where the photo shows it. Under 1 px is good.">
              <dt>Reprojection error</dt>
              <dd>{current.colmap_error_px == null ? '–' : `${current.colmap_error_px.toFixed(1)} px`}</dd>
            </div>
          </dl>

          <div className="fm-photo-marks">
            <label>
              <span className="fm-muted">{many ? `Flag ${chosen}` : 'Flag'}</span>
              <select value={flag} onChange={(e) => props.onFlag(e.target.value)}>
                {!(flag in FLAG_BADGE) && <option value={flag} disabled>{flags.size > 1 ? 'Mixed' : flag || 'None'}</option>}
                {Object.entries(FLAG_BADGE)
                  .filter(([value]) => value !== 'unscored' || value === flag)
                  .map(([value, { label }]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <label>
              <input
                type="checkbox"
                checked={tickedHere === selected.length}
                ref={(box) => { if (box) box.indeterminate = tickedHere > 0 && tickedHere < selected.length }}
                onChange={(e) => props.onTick(e.target.checked)}
              />
              For reconstruction
            </label>
            <DefectForm sessionId={sessionId} photos={selected} />
          </div>
          {use?.reason && selected[0]!.usable && <p className="fm-muted">{`A run will not use this photo: ${use.reason}.`}</p>}
        </>
      ) : (
        <>
          <div className="fm-photo-none">
            {back}
            <h2>{shown.length ? 'Choose a photo' : 'No photo to show'}</h2>
            <p className="fm-muted">Its details and everything you can change about it appear here.</p>
          </div>
          {done}
        </>
      )}

      <footer className="fm-photo-selection">
        <strong role="status">{selected.length ? `${chosen} selected` : 'Nothing selected'}</strong>
        <Button variant="quiet" disabled={!shown.length} aria-label={`Select all ${shown.length}`} onClick={props.onAll}>{`All ${shown.length}`}</Button>
        <Button variant="quiet" disabled={!usable} aria-label={`Select usable ${usable}`} onClick={props.onUsable}>
          {`Usable ${usable}`}
        </Button>
        <Button variant="quiet" disabled={!selected.length} onClick={props.onClear}>Clear</Button>
        <p>Changes here apply to every selected photo.</p>
      </footer>
    </aside>
  )
}
