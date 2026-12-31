import { useState } from 'react'
import type { ReactNode } from 'react'
import { Button } from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import { OpenButton, Over, OverPanel } from '../../shared/components/Over'
import { useOver } from '../../shared/components/useOver'
import { runName } from '../../shared/jobs/status'
import { countOf } from '../../shared/utils/count'
import type { Annotation, GeoTransform, Job, Reconstruction } from '../../types/api'
import type { SavedMeasurement } from './measureDrawing'
import NotesPanel from './NotesPanel'
import RunPanel, { FileLine } from './RunPanel'
import { useScene } from './scene'
import SceneActions from './SceneActions'
import type { GapsLayer, LabelsLayer } from './SceneActions'
import SceneTools from './SceneTools'
import ToolPanel from './ToolPanel'
import type { ActiveTool } from './types'
import type { Drawing } from './useDrawing'
import { gpsToWorld } from './useViewerCoords'

export interface ScenePanelsProps {
  running: Job[]
  completed: Job[]
  activeId: number | null
  details: Reconstruction | undefined
  onChooseRun: (id: number) => void
  drawing: Drawing
  /** The scene has a scale and a location. */
  measuring: boolean
  geoTransform: GeoTransform | undefined
  notes: Annotation[]
  measurements: SavedMeasurement[]
  /** Whether those are all of them. */
  notesRead: 'loading' | 'failed' | 'done'
  gaps: GapsLayer
  labels: LabelsLayer
  /** SceneNotice, where there is something to say about the scene. */
  notice: ReactNode
}

/** Everything that lies on the scene. */
export default function ScenePanels(props: ScenePanelsProps) {
  return <Over><Panels {...props} /></Over>
}

function Panels({
  running, completed, activeId, details, onChooseRun, drawing, measuring, geoTransform, notes, measurements,
  notesRead, gaps, labels, notice,
}: ScenePanelsProps) {
  const scene = useScene()
  const { narrow, open, setOpen, close, toButton } = useOver()
  // Open at first, and then as the person left it.
  const [notesOpen, setNotesOpen] = useState<'first' | 'again' | null>('first')
  const [flying, setFlying] = useState(false)
  const ready = scene?.ready ? scene : null

  function choose(tool: ActiveTool) {
    drawing.chooseTool(tool)
    setOpen(null)
    if (narrow) setFlying(false)
    ready?.focus()
  }
  function fly(next: boolean) {
    setFlying(next)
    setOpen(null)
  }

  const tools = ready && (
    <SceneTools
      active={drawing.activeTool}
      onChoose={choose}
      measuring={measuring}
      surfaceReason={measuring && !drawing.surfaceGate.available ? drawing.surfaceGate.reason : null}
      drawn={drawing.measurePoints.length > 0}
      onClear={drawing.clear}
      onReset={() => { ready.reset(); setOpen(null); ready.focus() }}
    />
  )
  const actions = activeId !== null && (
    <SceneActions runId={activeId} scene={ready} gaps={gaps} labels={labels} flying={flying} onFly={fly} />
  )
  const count = notes.length + measurements.length
  const listed = activeId !== null && (
    <NotesPanel
      runId={activeId}
      notes={notes}
      measurements={measurements}
      read={notesRead}
      geoTransform={geoTransform}
      onShowNote={ready && geoTransform && measuring
        ? (note) => drawing.setFocus(gpsToWorld({ lat: note.lat, lon: note.lon, alt: note.alt_m }, geoTransform))
        : undefined}
      onShowMeasurement={ready ? ({ points }) => {
        const middle = (axis: 'x' | 'y' | 'z') => points.reduce((sum, p) => sum + p[axis], 0) / points.length
        drawing.setFocus({ x: middle('x'), y: middle('y'), z: middle('z') })
      } : undefined}
    />
  )
  const notesShown = narrow ? open === 'notes' : notesOpen !== null
  const chosen = completed.find((job) => job.id === activeId)
  const runLabel = chosen ? runName(chosen) : `${countOf(running.length, 'run')} in progress`

  return (
    <>
      <div className="fm-over-side">
        {notice}
        {tools && narrow && <OpenButton name="tools" at="top"><Icon name="ruler" />Tools</OpenButton>}
        {tools && (!narrow || open === 'tools') && (
          <section aria-label="Tools" className="fm-panel fm-sheet fm-sheet-tools">{tools}</section>
        )}
        <div className="fm-over-foot">
          {narrow ? (
            <OpenButton name="run" at="left">
              <span className="fm-run-button">
                {runLabel}
                {scene?.file.text && <small>{scene.file.text}</small>}
              </span>
              <Icon name="down" />
            </OpenButton>
          ) : (
            <div className="fm-panel fm-line">
              <OpenButton name="run">{runLabel}<Icon name="down" /></OpenButton>
              {scene && <FileLine file={scene.file} />}
            </div>
          )}
          {open === 'run' && (
            <OverPanel title="Runs" onClose={close}>
              {narrow && scene && <FileLine file={scene.file} />}
              <RunPanel running={running} completed={completed} activeId={activeId} details={details} onChoose={onChooseRun} />
              {narrow && actions}
            </OverPanel>
          )}
        </div>
      </div>
      <div className="fm-over-side">
        {activeId !== null && ready && (
          <ToolPanel
            runId={activeId} drawing={drawing} scene={ready} warning={geoTransform?.warning}
            covered={narrow && (open !== null || flying)}
          />
        )}
        {listed && (narrow
          ? <OpenButton name="notes" at="right"><Icon name="pin" />{count > 0 ? countOf(count, 'note') : 'Notes'}</OpenButton>
          : !notesShown && (
            <Button variant="ghost" autoFocus onClick={() => setNotesOpen('again')}>
              <Icon name="pin" />{count > 0 ? countOf(count, 'note') : 'Notes'}
            </Button>
          ))}
        {listed && notesShown && (
          <OverPanel
            title="Notes and measurements" takeFocus={!narrow && notesOpen === 'again'}
            onClose={narrow ? close : () => setNotesOpen(null)}
          >
            {listed}
          </OverPanel>
        )}
        <div className="fm-over-foot">
          {!narrow && actions}
          {ready && flying && !(narrow && open !== null) && (
            <OverPanel
              title="Flythrough" takeFocus={narrow}
              onClose={() => { toButton(narrow ? 'run' : 'flythrough'); setFlying(false) }}
            >
              {ready.flythrough}
            </OverPanel>
          )}
        </div>
      </div>
    </>
  )
}
