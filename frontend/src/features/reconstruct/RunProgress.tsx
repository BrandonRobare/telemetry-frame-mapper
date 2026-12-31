import { useEffect, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import { Icon } from '../../shared/components/Icon'
import { Numbers } from '../../shared/components/Numbers'
import { Progress } from '../../shared/components/Progress'
import { formatDuration, runDoing, runTitle, stepText } from '../../shared/jobs/status'
import { useMapStore } from '../../shared/stores/mapStore'
import { capital } from '../../shared/utils/capital'
import type { Job } from '../../types/api'
import { ReconstructionLog } from '../jobs/ReconstructionLog'
import { useSystemResources } from '../splat/queries'
import { usePlaced, useRunPhotos, useWaitsFor } from './queries'
import { Few } from './RunPhotos'
import { lastLike, runSteps } from './runSteps'

export function CancelRun({ run }: { run: Job }) {
  const qc = useQueryClient()
  const [asking, setAsking] = useState(false)
  const cancel = useMutation({
    mutationFn: () => post(`/reconstruction/${run.id}/cancel`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['jobs'] }),
  })
  return (
    <>
      <Button variant="ghost" disabled={cancel.isPending || run.status === 'cancelling'} onClick={() => setAsking(true)}>Cancel run</Button>
      {cancel.error && <p role="alert" className="fm-error">{cancel.error.message}</p>}
      <ConfirmDialog
        open={asking}
        title={`Cancel run ${run.id}?`}
        description="What it has done so far is lost. The photos and the earlier runs stay."
        confirmLabel="Cancel run"
        cancelLabel="Keep running"
        danger
        onCancel={() => setAsking(false)}
        onConfirm={() => { setAsking(false); cancel.mutate() }}
      />
    </>
  )
}

/** The time since a run began. It draws itself again every second. */
function TimeSoFar({ since }: { since: string }) {
  const [, setNow] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setNow((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [])
  return formatDuration(since, null)
}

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
      {steps.length > 0 && (
        <section aria-label="Steps">
          <div className="fm-head"><h2>Steps</h2></div>
          <ol className="fm-steps">
            {steps.map(({ name, text, state }, i) => (
              <li key={name} data-state={state}>
                {state === 'pending' ? <span className="fm-step-number" aria-hidden="true">{i + 1}</span> : <Icon name={state === 'done' ? 'check' : 'right'} />}
                <span>{name}</span>{' '}
                <span>{text}</span>
              </li>
            ))}
          </ol>
        </section>
      )}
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
