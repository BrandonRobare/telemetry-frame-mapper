import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { stepText } from '../../shared/jobs/status'
import { useTeslaScenes, type TeslaBuild } from '../tesla/useTeslaScenes'
import { ReconstructionLog } from './ReconstructionLog'
import { RestartRun } from './RestartRun'
import { settingsLine } from './settingsLine'
import type { Entry } from './useRuns'

/** A long error gives its reason last. */
function showEnd(box: HTMLElement | null) {
  if (box) box.scrollTop = box.scrollHeight
}

function LiveBuild({ build }: { build: TeslaBuild }) {
  const qc = useQueryClient()
  const { data: scenes } = useTeslaScenes(build.target_id)
  const cancel = useMutation({
    mutationFn: () => post(`/jobs/queue/${build.id}/cancel`),
    onSettled: () => Promise.all([['tesla-builds'], ['tesla-scenes']].map((queryKey) => qc.invalidateQueries({ queryKey }))),
  })
  const step = scenes?.find((s) => s.job_id === build.id)?.step
  return (
    <>
      {step && <p>{stepText(step)}</p>}
      <Button variant="ghost" disabled={cancel.isPending} onClick={() => cancel.mutate()}>Cancel</Button>
      {cancel.error && <p role="alert" className="fm-error">{cancel.error.message}</p>}
    </>
  )
}

/** All there is to know about a run: why it failed, starting it again, its settings and its log. */
export function RunDetails({ entry, onStarted }: { entry: Entry; onStarted: (id: number) => void }) {
  const { run, build, live, status, error } = entry
  const unfinished = status === 'failed' || status === 'cancelled'
  return (
    <>
      {unfinished && (
        // Focusable, so that the keyboard can scroll it.
        <div ref={showEnd} className="fm-run-error" role="region" aria-label="What went wrong" tabIndex={0}>
          {error ?? 'No reason was recorded.'}
        </div>
      )}
      {run && unfinished && <RestartRun recId={run.id} onStarted={onStarted} />}
      {run && live && run.step && <p>{stepText(run.step)}</p>}
      {build && live && <LiveBuild build={build} />}
      {run?.effective_splat_settings && <p className="fm-muted">{settingsLine(run.effective_splat_settings)}</p>}
      {run && status !== 'pending' && <ReconstructionLog recId={run.id} finished={!live} />}
    </>
  )
}
