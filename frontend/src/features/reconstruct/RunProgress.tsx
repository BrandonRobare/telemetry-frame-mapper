import { Button } from '../../shared/components/Button'
import { Numbers } from '../../shared/components/Numbers'
import { Progress } from '../../shared/components/Progress'
import { formatDuration, runDoing, runTitle, stepText } from '../../shared/jobs/status'
import { useMapStore } from '../../shared/stores/mapStore'
import { capital } from '../../shared/utils/capital'
import type { Job } from '../../types/api'
import { ReconstructionLog } from '../jobs/ReconstructionLog'
import { useSystemResources } from '../splat/queries'
import { usePlaced, useRunPhotos, useWaitsFor } from './queries'
import { Steps, TimeSoFar } from './RunParts'
import { Few } from './RunPhotos'
import { lastLike, runSteps } from './runSteps'

/** The run that is not finished: how far it is, its steps, its photos and its log. */
export default function RunProgress({ run, runs }: { run: Job; runs: Job[] }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const { data: tools } = useSystemResources()
  const { data: photos = [] } = useRunPhotos(run.id)
  const waiting = run.status === 'pending'
  const waitsFor = useWaitsFor(waiting)
  const placed = usePlaced(run.id, run.status === 'running_gsplat')
  const steps = runSteps(run, placed, tools?.accelerator.splat_backend_available !== false)
  const last = lastLike(runs, run.preset)
  const merged = run.source_session_ids?.length ?? 1

  return (
    <div className="fm-parts">
      <section aria-label="Progress">
        <div className="fm-far">
          {!waiting && <span className="fm-number">{Math.floor(run.progress_pct)}%</span>}
          <span role="status">{runDoing(run)}</span>
        </div>
        {waiting ? <p>{waitsFor ?? 'Loading…'}</p> : <Progress label={`${runTitle(run.id)}: progress`} value={run.progress_pct} />}
        {run.status === 'running_remote' && run.step && <p>{stepText(run.step)}</p>}
        <Numbers
          columns={4}
          of={{
            'Time so far': run.started_at && <TimeSoFar since={run.started_at} />,
            ...(last && { [`${runTitle(last.id)} took`]: formatDuration(last.started_at!, last.completed_at) }),
            Photos: run.frames_used.toLocaleString(),
            Quality: capital(run.preset),
            Sessions: merged > 1 && merged,
          }}
        />
      </section>
      {steps.length > 0 && <Steps steps={steps} />}
      {photos.length > 0 && (
        <section aria-label="Photos in this run">
          <div className="fm-head">
            <h2>Photos in this run</h2>
            <Button variant="quiet" onClick={() => setRequestedTab('review')}>Open Frames</Button>
          </div>
          <Few ids={photos} count={20} />
        </section>
      )}
      <section aria-label="Log">
        <p className="fm-muted">You can use the other screens meanwhile. Keep the app open.</p>
        {!waiting && <ReconstructionLog recId={run.id} />}
      </section>
    </div>
  )
}
