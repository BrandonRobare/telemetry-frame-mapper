import { isLiveReconstructionStatus } from '../../shared/api/reconstructionStatusEvents'
import { StatusBadge } from '../../shared/components/Badge'
import EmptyState from '../../shared/components/EmptyState'
import { Fold } from '../../shared/components/Fold'
import ReadError from '../../shared/components/ReadError'
import { reconstructionStatusBadge, runName, runTitle } from '../../shared/jobs/status'
import { useMapStore } from '../../shared/stores/mapStore'
import { RunDetails } from '../jobs/RunDetails'
import { ofRun } from '../jobs/useRuns'
import { useAllJobsForSession } from '../splat/queries'
import FinishedRuns from './FinishedRuns'
import NewRun from './NewRun'
import { Cancel } from './RunParts'
import RunProgress from './RunProgress'
import { useStarted } from './useStarted'

/** A session's runs. What the newest one is doing, or why it failed, stands before the form for another. */
function Runs({ sessionId }: { sessionId: number }) {
  const { data, isLoadingError } = useAllJobsForSession(sessionId)
  const runs = [...(data ?? [])].sort((a, b) => b.id - a.id)
  const live = runs.find((run) => isLiveReconstructionStatus(run.status))
  const failed = !live && runs[0]?.status === 'failed' ? runs[0] : undefined
  const first = live ?? failed
  const others = runs.filter((run) => run !== first)
  const onStarted = useStarted(live?.id)

  const form = <NewRun sessionId={sessionId} runs={runs} live={live} onStarted={onStarted} />
  return (
    <div className="fm-split">
      <div className="fm-main">
        <div className="fm-main-head">
          <h1 id="in-work" tabIndex={-1}>{!data ? 'Reconstruct' : first ? runName(first) : 'New run'}</h1>
          {live && (
            <Cancel
              label="Cancel run" what={runTitle(live.id).toLowerCase()} stays="The photos and the earlier runs stay."
              path={`/reconstruction/${live.id}/cancel`} off={live.status === 'cancelling'} refresh={[['jobs']]}
            />
          )}
          {failed && <StatusBadge {...reconstructionStatusBadge(failed.status)} />}
        </div>
        {isLoadingError ? <ReadError what="the runs" /> : !data ? <p role="status">Loading…</p> : (
          <>
            {live && <RunProgress key={live.id} run={live} runs={runs} />}
            {failed && <div className="fm-stack"><RunDetails key={failed.id} entry={ofRun(failed)} onStarted={onStarted} /></div>}
            {first ? <Fold title={<h2>New run</h2>}>{form}</Fold> : form}
          </>
        )}
      </div>
      {others.length > 0 && <FinishedRuns runs={others} onStarted={onStarted} />}
    </div>
  )
}

export default function ReconstructTab() {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  if (sessionId === null) {
    return (
      <EmptyState
        title="No session selected"
        description="Choose a session to build a 3D scene from its photos."
        actionLabel="Open Overview"
        onAction={() => setRequestedTab('overview')}
      />
    )
  }
  return <Runs key={sessionId} sessionId={sessionId} />
}
