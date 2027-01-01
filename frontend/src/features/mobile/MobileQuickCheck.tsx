import { useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import { isLiveReconstructionStatus } from '../../shared/api/reconstructionStatusEvents'
import { StatusBadge } from '../../shared/components/Badge'
import { Field } from '../../shared/components/Field'
import { Numbers } from '../../shared/components/Numbers'
import { Progress } from '../../shared/components/Progress'
import ReadError from '../../shared/components/ReadError'
import { Skeleton, SkeletonText } from '../../shared/components/Skeleton'
import { reconstructionStatusBadge, runName, runSession, stepText } from '../../shared/jobs/status'
import { SessionStateLine } from '../../shared/pipeline/SessionStateLine'
import { usePipelineStatus } from '../../shared/pipeline/usePipelineStatus'
import { useMapStore } from '../../shared/stores/mapStore'
import { percent } from '../../shared/utils/percent'
import type { Job } from '../../types/api'
import { useQuickReport } from '../map/hooks/useQuickReport'
import { useSession } from '../map/hooks/useSession'
import PhotoCheck from '../overview/PhotoCheck'
import { useSessions } from '../sessions/useSessions'
import { useAllJobsForSession } from '../splat/queries'

/** What runs now, in any session. The server names those first. */
function useLiveRuns() {
  return useQuery({
    queryKey: ['jobs'],
    queryFn: () => get<Job[]>('/jobs/'),
    select: (runs: Job[]) => runs.filter((run) => isLiveReconstructionStatus(run.status)),
    refetchInterval: (query) => (query.state.data?.some((run) => isLiveReconstructionStatus(run.status)) ? 3000 : 10_000),
  })
}

function Run({ run, session }: { run: Job; session?: string }) {
  const name = runName(run)
  return (
    <li className="fm-panel fm-stack">
      <div className="fm-line">
        <strong>{name}</strong>
        <StatusBadge {...reconstructionStatusBadge(run.status, run.sessions_left_out)} />
      </div>
      {session && <p className="fm-muted">{session}</p>}
      {run.status !== 'complete' && (
        <>
          <Progress label={name} value={run.progress_pct} />
          <p className="fm-muted">{[percent(run.progress_pct), run.step && stepText(run.step)].filter(Boolean).join(' · ')}</p>
        </>
      )}
    </li>
  )
}

/* Phone-sized quick-check view (issue #364): a single-column, read-only snapshot of a session's
   status, its photo check and what runs, for somebody who looks at a phone in the field. Lives at
   /mobile (or /m), without the frame of the app, and reads what Overview and Activity read. */
export default function MobileQuickCheck() {
  const { data: sessions, isLoading: sessionsLoading, isLoadingError: sessionsFailed } = useSessions(null)
  const selectedSessionId = useMapStore((s) => s.selectedSessionId)
  const setSession = useMapStore((s) => s.setSession)
  const { data: session } = useSession(selectedSessionId)
  const { data: quickReport, isLoading: reportLoading, isLoadingError: reportFailed } = useQuickReport(selectedSessionId)
  const status = usePipelineStatus(selectedSessionId)
  const { data: runs } = useAllJobsForSession(selectedSessionId)
  const { data: live = [], isLoadingError: liveFailed } = useLiveRuns()
  const elsewhere = live.filter((run) => run.session_id !== selectedSessionId)

  // Auto-select a session so the field operator isn't left staring at an empty
  // page — mirrors SessionPicker's behavior on the desktop shell (#364).
  useEffect(() => {
    const first = sessions?.[0]
    if (!sessions || !first) return
    if (selectedSessionId === null || !sessions.some((s) => s.id === selectedSessionId)) {
      setSession(first.id)
    }
  }, [sessions, selectedSessionId, setSession])

  const flight = status.source !== 'tesla'
  const step = status.stageList.findIndex((s) => s.key === status.stage) + 1

  return (
    <div className="fm-app">
      <header className="fm-bar fm-shared-bar">
        <div><h1>Quick check</h1></div>
        <a href="/" className="fm-button">Full app</a>
      </header>
      <main id="main" tabIndex={-1}>
        <div className="fm-main fm-quick fm-stack">
          {sessionsFailed ? <ReadError what="the sessions" /> : sessionsLoading ? <Skeleton height={36} radius="var(--radius-sm)" /> : !sessions?.length ? (
            <p className="fm-muted">Nothing is imported yet. Use the full app to import photos or clips.</p>
          ) : (
            <Field label="Session">
              {(control) => (
                <select {...control} value={selectedSessionId ?? ''} onChange={(event) => setSession(Number(event.target.value))}>
                  {sessions.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              )}
            </Field>
          )}

          {!sessionsFailed && (status.readFailed || liveFailed) && <ReadError />}
          {selectedSessionId !== null && session && (
            <>
              <section aria-label="Session status">
                <p className="fm-muted">Step {step} of {status.stageList.length} · <SessionStateLine status={status} /></p>
                <Numbers columns={4} of={{
                  Photos: flight && session.photo_count,
                  Usable: flight && session.usable_count,
                  Coverage: flight && percent(status.coverage?.coverage_pct),
                  Progress: `${status.progress}%`,
                }} />
              </section>

              {flight && (
                <div className="fm-panel">
                  {reportFailed ? <ReadError what="the photo check" /> : reportLoading ? <SkeletonText lines={3} /> : quickReport
                    ? <PhotoCheck report={quickReport} />
                    : <p className="fm-muted">The photos of this session are not checked yet.</p>}
                </div>
              )}

              {/* The scenes of a drive are no runs of their own. */}
              {flight && runs && (
                <section aria-label="Runs of this session" className="fm-stack">
                  <h2>Runs of this session</h2>
                  {runs.length === 0 && <p className="fm-muted">No run yet.</p>}
                  <ul className="fm-stack">{runs.slice(0, 5).map((run) => <Run key={run.id} run={run} />)}</ul>
                </section>
              )}
            </>
          )}

          {elsewhere.length > 0 && (
            <section aria-label="In other sessions" className="fm-stack">
              <h2>In other sessions</h2>
              <ul className="fm-stack">
                {elsewhere.map((run) => (
                  <Run key={run.id} run={run} session={runSession(sessions?.find((s) => s.id === run.session_id)?.name ?? `Session ${run.session_id}`, run)} />
                ))}
              </ul>
            </section>
          )}
        </div>
      </main>
    </div>
  )
}
