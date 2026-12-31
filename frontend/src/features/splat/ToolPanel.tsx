import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { countOf } from '../../shared/utils/count'
import { formatMeasure } from './measureDrawing'
import type { DrawnMeasurement, SavedMeasurement } from './measureDrawing'
import ProfilePanel from './ProfilePanel'
import type { SceneControls } from './scene'
import { TOOLS } from './tools'
import type { MeasurePoint } from './types'
import type { Drawing } from './useDrawing'
import VolumePanel from './VolumePanel'

const RESULTS = {
  'measure-dist': 'Distance', 'measure-area': 'Area',
  'measure-profile': 'Elevation profile', 'measure-volume': 'Cut and fill volume',
}

/** What the tool in use has so far, what can be done with it, and then its result. */
export default function ToolPanel({ runId, drawing, scene, warning, covered }: {
  runId: number
  drawing: Drawing
  scene: SceneControls
  /** Why heights may be wrong; goes into the downloads. */
  warning?: string
  /** Another panel lies here now. */
  covered: boolean
}) {
  const { activeTool, measureMode, measurePoints, finished, measured, surfaceStatus, profileSamples, volumeResult } = drawing
  const tool = activeTool === 'none' ? null : TOOLS[activeTool]
  const title = tool?.name ?? (finished && measureMode ? RESULTS[measureMode] : null)
  const note = scene.clickNote
  const placed = scene.corners

  const value = measured && <strong>{formatMeasure(measured.value, measured.unit)}</strong>
  let says: ReactNode = null
  if (tool) {
    if (placed === 0) says = tool.start
    else if (placed < tool.needs) says = `${placed} of ${activeTool === 'measure-dist' ? '' : 'at least '}${countOf(tool.needs, tool.point)}`
    else if (measured) says = <>{value} horizontal, {countOf(measured.points.length, tool.point)}</>
    else says = countOf(placed, tool.point)
  } else if (finished && value) {
    says = <><span className="sr-only">{title}: </span>{value} horizontal</>
  } else if (profileSamples.length > 0) {
    says = 'The elevation profile is ready.'
  } else if (volumeResult) {
    says = 'The volume is ready.'
  }
  const box = useRef<HTMLElement>(null)
  /** The drawing goes, and the scene gets the keyboard, unless something elsewhere has it by now. */
  function clear() {
    const focused = document.querySelector(':focus')
    if (!focused || box.current!.contains(focused)) scene.focus()
    drawing.clear()
  }

  return (
    <section ref={box} aria-label={title ?? undefined} className={title && !covered ? 'fm-panel fm-sheet fm-tool' : 'sr-only'}>
      {title && <h2>{title}</h2>}
      {/* Always in the page, or its first words would not be read out. Each line is read once, when it changes. */}
      <div role="status" aria-label="Scene messages" aria-atomic="false">
        {says && <p key={`${activeTool} ${placed} ${measured?.value}`} className="fm-tool-says">{says}</p>}
        {note && note.kind !== 'error' && <p key={note.text}>{note.text}</p>}
        {surfaceStatus && surfaceStatus.kind !== 'error' && <p key={surfaceStatus.text}>{surfaceStatus.text}</p>}
      </div>
      {/* Covered, it only hides: a name typed for a measurement stays, and so does its saving. */}
      {title && (
        <div hidden={covered}>
          {note?.kind === 'error' && <p role="alert">{note.text}</p>}
          {surfaceStatus?.kind === 'error' && <p role="alert">{surfaceStatus.text}</p>}
          {tool && (
            <div className="fm-tool-row">
              {activeTool !== 'annotate' && activeTool !== 'measure-dist' && (
                <Button
                  variant="ghost" disabled={placed < tool.needs}
                  onClick={() => { scene.focus(); scene.finish() }}
                >
                  Finish
                </Button>
              )}
              {activeTool !== 'annotate' && (
                <Button variant="ghost" disabled={placed === 0} onClick={scene.undo}>Undo point</Button>
              )}
              <Button variant="quiet" onClick={() => { scene.focus(); drawing.leaveTool() }}>Cancel</Button>
            </div>
          )}
          {finished && measured && !drawing.onPlane && (
            <SaveForm
              key={drawing.drawing} runId={runId} measured={measured} ready={measured.points === measurePoints}
              onDone={clear}
            />
          )}
          {finished && !(measured && !drawing.onPlane) && (
            <>
              {measured && <p role="alert">This drawing cannot be saved: a point is on the flat plane, not the ground.</p>}
              <ProfilePanel samples={profileSamples} warning={warning} />
              {volumeResult && <VolumePanel volume={volumeResult} warning={warning} />}
              {(profileSamples.length > 0 || volumeResult) && <p>Profile and volume results cannot be saved.</p>}
              <div className="fm-tool-row">
                <Button variant="quiet" onClick={clear}>Clear</Button>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  )
}

function SaveForm({ runId, measured: { points, ...value }, ready, onDone }: {
  runId: number
  measured: DrawnMeasurement & { points: MeasurePoint[] }
  /** The value is the one of all points. */
  ready: boolean
  /** Saved, or not wanted. */
  onDone: () => void
}) {
  const queryClient = useQueryClient()
  const queryKey = ['measurements', runId]
  const [name, setName] = useState('')
  // A second press can arrive before the button is disabled.
  const saving = useRef(false)
  const save = useMutation({
    mutationFn: () => post<SavedMeasurement>(`/reconstruction/${runId}/measurements`, {
      ...value,
      label: name.trim() || null,
      points: points.map(({ worldPos: { x, y, z }, gps }) => ({ x, y, z, ...gps })),
    }),
    onSuccess: (saved) => {
      // In the list at once, so that it does not leave the scene in between.
      queryClient.setQueryData<SavedMeasurement[]>(queryKey, (all) => all && [...all, saved])
      void queryClient.invalidateQueries({ queryKey })
    },
    onSettled: () => { saving.current = false },
  })
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        if (saving.current) return
        saving.current = true
        // Here and not above: a drawing that was left while it was saved must not clear the next one.
        save.mutate(undefined, { onSuccess: onDone })
      }}
    >
      <label>
        Name (optional)
        <input value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      {save.error && <p role="alert">Could not save: {save.error.message}</p>}
      <div className="fm-tool-row">
        <Button type="submit" variant="ghost" disabled={save.isPending || !ready}>Save</Button>
        <Button variant="quiet" onClick={onDone}>Cancel</Button>
      </div>
    </form>
  )
}
