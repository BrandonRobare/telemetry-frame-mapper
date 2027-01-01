import { useId, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { useMapStore } from '../../shared/stores/mapStore'
import { countOf } from '../../shared/utils/count'
import { formatMoment } from '../../shared/utils/day'
import DriveStrip from './DriveStrip'
import { driveName, useTeslaTiming, type TeslaDrive } from './useTeslaCapture'
import { teslaScenesKey, type TeslaScene } from './useTeslaScenes'
import WindowAnswer from './WindowAnswer'

interface Props {
  sessionId: number
  /** Those with a saved part, one at least. */
  drives: [TeslaDrive, ...TeslaDrive[]]
  /** The files are there to read. */
  connected: boolean
  scenes: TeslaScene[]
  /** The one being built. A session has one at a time. */
  live: TeslaScene | undefined
  onStarted: (id: number) => void
}

/** A scene from the saved part of a drive: what it takes, how it is built, and Build. */
export default function NewScene({ sessionId, drives, connected, scenes, live, onStarted }: Props) {
  const qc = useQueryClient()
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const [digest, setDigest] = useState<string | null>(null)
  const [wanted, setWanted] = useState(true)
  const [noteId, carsHint] = [useId(), useId()]
  const drive = drives.find((d) => d.digest === digest) ?? drives[0]
  const { data: timing, error } = useTeslaTiming(sessionId, drive)
  const noDetector = timing?.moving_cars_blocker

  const build = useMutation({
    mutationFn: () => post<{ scene_id: number }>(`/sessions/${sessionId}/tesla/drives/${drive.digest}/scene`, {
      take_out_moving_cars: wanted && !noDetector,
    }),
    onSuccess: ({ scene_id }) => onStarted(scene_id),
    // Pending until the list is there, so that Build cannot be pressed in between.
    onSettled: () => Promise.all([teslaScenesKey(sessionId), ['tesla-builds']].map((queryKey) => qc.invalidateQueries({ queryKey }))),
  })

  const part = timing?.window
  const built = scenes.some((s) => s.state === 'complete')
  const reason = live ? `Scene ${live.id} is not finished yet.` : timing?.scene_blocker
  return (
    <div className="fm-parts">
      <section aria-label="Part of the drive">
        {drives.length > 1 && (
          <div className="fm-run-options">
            <label>
              <span>Drive</span>
              <select value={drive.digest} onChange={(e) => setDigest(e.target.value)}>
                {drives.map((d) => <option key={d.digest} value={d.digest}>{driveName(d)}</option>)}
              </select>
            </label>
          </div>
        )}
        {error && <p role="alert" className="fm-error">{error.message}</p>}
        {!timing && !error && <p role="status">Loading the drive…</p>}
        {part && (
          <DriveStrip
            key={drive.digest}
            path={connected ? `/sessions/${sessionId}/tesla/drives/${drive.digest}` : null}
            role={timing.cameras[0] ?? 'front'}
            duration={timing.duration_us}
            part={{ start: part.start_us, end: part.end_us }}
          />
        )}
        <div className="flex flex-wrap items-center gap-x-6">
          {part && <p><strong>{countOf(Math.round((part.end_us - part.start_us) / 1e6), 'second')} of {formatMoment(drive.start_time)}.</strong></p>}
          <Button variant="quiet" className="-ml-3" onClick={() => setRequestedTab('review')}>Choose in Clips</Button>
        </div>
        {/* Beside the button stands why a scene cannot be built. */}
        {part && timing.window_blocker === null && <WindowAnswer window={part} blocker={null} />}
      </section>

      {timing && (
        <section aria-label="How it is built">
          {!timing.scene_blocker && (
            <>
              <div className="fm-head"><h2>Options</h2></div>
              <label className="fm-tick">
                <input
                  type="checkbox" checked={wanted && !noDetector} disabled={!!noDetector} aria-describedby={carsHint}
                  onChange={(e) => setWanted(e.target.checked)}
                />
                <strong>Take out moving cars</strong>
              </label>
              <p id={carsHint} className="fm-tick-hint">
                {noDetector ?? 'Adds about 2 minutes. If a parked car goes missing, build again without it.'}
              </p>
            </>
          )}
          <div className="fm-start-run">
            <Button
              aria-describedby={noteId}
              disabled={!!reason}
              loading={build.isPending}
              loadingLabel="Starting…"
              // A double click starts one build.
              onClick={(e) => { if (e.detail < 2) build.mutate() }}
            >
              {built ? 'Build again' : 'Build scene'}
            </Button>
            <p id={noteId}>
              {reason ?? (
                <>
                  <strong>Will produce a 3D scene.</strong>{' '}
                  <span className="fm-muted">
                    {built && 'The scenes you have stay. '}
                    22 seconds of driving took 15 to 20 minutes on a Mac with an M5 chip. Keep the app open until it is done.
                  </span>
                </>
              )}
            </p>
          </div>
          {build.error && <p role="alert" className="fm-error">{build.error.message}</p>}
        </section>
      )}
    </div>
  )
}
