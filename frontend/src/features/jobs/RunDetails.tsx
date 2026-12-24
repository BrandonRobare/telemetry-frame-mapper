import { Button } from '../../shared/components/Button'
import { useMapStore } from '../../shared/stores/mapStore'
import { useSessions } from '../sessions/useSessions'
import type { Job } from '../../types/api'
import { ReconstructionLog } from './ReconstructionLog'
import { RestartRun } from './RestartRun'

/** Everything about a run that did not finish: its error, session, log and restart. */
export function RunDetails({ job, onStarted }: { job: Job; onStarted: (id: number) => void }) {
  const { data: sessions } = useSessions(null)
  const setSession = useMapStore((s) => s.setSession)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const name = sessions?.find((s) => s.id === job.session_id)?.name ?? `Session ${job.session_id}`
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '4px 0' }}>
      <div
        data-testid="run-error"
        style={{
          whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', userSelect: 'text',
          color: job.status === 'failed' ? 'var(--danger)' : 'var(--text-muted)',
        }}
      >
        {job.error_msg ?? 'No error message was recorded.'}
      </div>
      <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
        Session:{' '}
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setSession(job.session_id)
            setRequestedTab('overview')
          }}
        >
          {name}
        </Button>
      </div>
      <RestartRun recId={job.id} onStarted={onStarted} />
      <ReconstructionLog recId={job.id} finished />
    </div>
  )
}
