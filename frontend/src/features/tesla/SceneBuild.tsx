import { useId, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { Caution } from '../../shared/components/Badge'
import Button from '../../shared/components/Button'
import { Progress } from '../../shared/components/Progress'
import { isLiveJobStatus } from '../../shared/jobs/status'
import { useMapStore } from '../../shared/stores/mapStore'
import { formatTime } from './time'
import type { components } from '../../types/api.generated'
import type { TeslaTiming } from './useTeslaCapture'
import { buildStep, teslaScenesKey, useTeslaScenes } from './useTeslaScenes'

type SceneOptions = components['schemas']['TeslaSceneOptions']

const muted = { color: 'var(--text-muted)' }

/** Build a 3D scene from a drive's saved window, follow it, stop it and open the result. */
export default function SceneBuild({ sessionId, timing }: { sessionId: number; timing: TeslaTiming }) {
  const qc = useQueryClient()
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const setTeslaSceneId = useMapStore((s) => s.setTeslaSceneId)
  const { data: scenes, error } = useTeslaScenes(sessionId)
  const run = useMutation({
    mutationFn: ({ path, body }: { path: string; body?: SceneOptions }) => post(path, body),
    onSettled: () => qc.invalidateQueries({ queryKey: teslaScenesKey(sessionId) }),
  })
  const [wanted, setWanted] = useState(true)
  const noDetector = timing.moving_cars_blocker
  const takeOut = wanted && !noDetector
  const carsHint = useId()
  // The second click of a double click would land on the button that took this one's place.
  const once = (path: string, body?: SceneOptions) => (e: React.MouseEvent) => {
    if (e.detail < 2) run.mutate({ path, body })
  }

  if (error) return <p role="alert" style={{ color: 'var(--danger)' }}>{error.message}</p>
  if (!scenes) return <p style={muted}>Loading…</p>
  const latest = scenes.find((s) => s.digest === timing.digest)
  const finished = scenes.find((s) => s.digest === timing.digest && s.state === 'complete')
  const live = latest && isLiveJobStatus(latest.state) ? latest : undefined
  const elsewhere = !live && scenes.some((s) => isLiveJobStatus(s.state))
  const blocker = elsewhere ? 'A scene of another drive is being built.' : timing.scene_blocker

  return (
    <div style={{ marginTop: 12 }}>
      <h3 className="text-sm font-semibold" style={{ margin: '0 0 6px' }}>3D scene</h3>
      <div role="status">
        {live && <p style={{ margin: '0 0 6px' }}>{buildStep(live)}</p>}
        {latest?.state === 'cancelled' && <p style={{ margin: '0 0 6px' }}>The build was cancelled.</p>}
        {(latest?.state === 'failed' || latest?.state === 'interrupted') && (
          <p style={{ color: 'var(--danger)', margin: '0 0 6px' }}>{latest.error}</p>
        )}
        {finished && !live && (
          <p style={{ margin: '0 0 6px' }}>
            {`Built from ${formatTime(finished.start_us)} to ${formatTime(finished.end_us)}, `}
            {`${finished.pictures?.toLocaleString()} pictures.`}
          </p>
        )}
      </div>
      {live ? (
        <>
          <Progress label="Scene build progress" value={live.state === 'pending' ? undefined : live.progress_pct} />
          <Button
            variant="ghost" size="sm" disabled={run.isPending} style={{ marginTop: 8 }}
            onClick={once(`/jobs/queue/${live.job_id}/cancel`)}
          >
            Cancel build
          </Button>
        </>
      ) : (
        <>
          <p className="text-xs" style={{ ...muted, margin: '0 0 8px' }}>
            On one Mac with an M5 chip, 22 seconds of driving took 15 to 20 minutes. Keep the
            app running until it is done.
          </p>
          {!timing.scene_blocker && (
            <div style={{ margin: '0 0 8px' }}>
              <label className="flex items-center gap-2" style={{ width: 'fit-content', cursor: noDetector ? 'default' : 'pointer' }}>
                <input
                  type="checkbox" checked={takeOut} disabled={!!noDetector} aria-describedby={carsHint}
                  onChange={(e) => setWanted(e.target.checked)}
                  style={{ accentColor: 'var(--accent)', width: 14, height: 14 }}
                />
                Take out moving cars
              </label>
              <p id={carsHint} className="text-xs" style={{ ...muted, margin: 0 }}>
                {noDetector ?? 'Adds about 2 minutes. If a parked car goes missing, build again without it.'}
              </p>
            </div>
          )}
          <div className="flex items-center gap-2 flex-wrap">
            {finished && (
              <Button size="sm" onClick={() => { setTeslaSceneId(finished.id); setRequestedTab('splat') }}>
                Open scene
              </Button>
            )}
            <Button
              variant={finished ? 'ghost' : 'primary'} size="sm" disabled={!!blocker || run.isPending}
              onClick={once(`/sessions/${sessionId}/tesla/drives/${timing.digest}/scene`, { take_out_moving_cars: takeOut })}
            >
              {finished ? 'Build again' : 'Build scene'}
            </Button>
          </div>
          {blocker && <Caution style={{ marginTop: 6 }}>{blocker}</Caution>}
        </>
      )}
      {run.error && <p role="alert" style={{ color: 'var(--danger)' }}>{run.error.message}</p>}
    </div>
  )
}
