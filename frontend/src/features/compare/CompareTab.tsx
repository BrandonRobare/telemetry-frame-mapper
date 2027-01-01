import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { isLiveJobStatus, reconstructionStatusBadge, runName, runSession, runTitle } from '../../shared/jobs/status'
import { apiUrl, del, get, post } from '../../shared/api/client'
import { Caution, StatusBadge } from '../../shared/components/Badge'
import { Button } from '../../shared/components/Button'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import { Field } from '../../shared/components/Field'
import ReadError from '../../shared/components/ReadError'
import { Table } from '../../shared/components/Table'
import { useSize } from '../../shared/hooks/useSize'
import { useToast } from '../../shared/hooks/useToast'
import { projectIdForApi, useMapStore } from '../../shared/stores/mapStore'
import type {
  ComparisonCell,
  ComparisonDiff,
  Job,
  Session,
  SessionComparison,
  SiteTrend,
} from '../../types/api'
import { CELL_MARKS, formatComparisonDates, formatComparisonSummary, markPaths, visibleComparisonCells } from './formatDiff'
import { formatTrendDate, formatTrendPercent, formatTrendValue } from './formatTrends'
import { comparisonGridJobs } from './comparisonGrid'
import CompareMapPane from './CompareMapPane'
import BackLine from '../../shared/navigation/BackLine'
import { countOf } from '../../shared/utils/count'

function useSessions() {
  return useQuery<Session[]>({
    queryKey: ['sessions'],
    queryFn: () => get<Session[]>('/sessions/'),
  })
}

/** Of every session. ponytail: the newest 200, which is one page of the server. */
function useFinishedRuns() {
  return useQuery<Job[]>({
    queryKey: ['jobs', 'finished'],
    queryFn: () => get<Job[]>('/jobs/?status=complete&limit=200'),
  })
}

function useComparison(comparisonId: number | null) {
  return useQuery<SessionComparison>({
    queryKey: ['comparison', comparisonId],
    queryFn: () => get<SessionComparison>(`/comparisons/${comparisonId!}`),
    enabled: comparisonId !== null,
    refetchInterval: (query) => (isLiveJobStatus(query.state.data?.status) ? 2000 : false),
  })
}

function useComparisonDiff(comparisonId: number | null, ready: boolean) {
  return useQuery<ComparisonDiff>({
    queryKey: ['comparison-diff', comparisonId],
    queryFn: () => get<ComparisonDiff>(`/comparisons/${comparisonId!}/diff`),
    enabled: comparisonId !== null && ready,
  })
}

function useProjectTrends(projectId: number | null) {
  return useQuery<SiteTrend>({
    queryKey: ['project-trends', projectId],
    queryFn: () => get<SiteTrend>(`/projects/${projectId!}/trends`),
    enabled: projectId !== null,
    staleTime: 30_000,
  })
}

function DiffMark({ type, d }: { type: keyof typeof CELL_MARKS; d: string }) {
  return (
    <path
      d={d}
      data-cells={type}
      style={type === 'new'
        ? { stroke: 'var(--data-new)', strokeWidth: 9, strokeLinecap: 'round' }
        : { stroke: 'var(--data-removed)', strokeWidth: 2.5 }}
    />
  )
}

/** The same mark beside its checkbox, as the legend. */
function DiffKey({ type }: { type: keyof typeof CELL_MARKS }) {
  return <svg aria-hidden="true" width="10" height="10" viewBox="-5 -5 10 10"><DiffMark type={type} d={`M0 0${CELL_MARKS[type]}`} /></svg>
}

function DiffOverlay({ cells }: { cells: ComparisonCell[] }) {
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useSize(box, (width, height) => setSize({ width, height }))
  const paths = useMemo(() => markPaths(cells, size.width, size.height), [cells, size])
  return (
    <div ref={box} className="fm-box" style={{ height: 360, position: 'relative', overflow: 'hidden' }}>
      {cells.length === 0 ? <p className="fm-muted absolute inset-0 flex items-center justify-center">Nothing to show.</p> : (
        <svg role="img" aria-label="Possible changes, seen from above" width="100%" height="100%">
          <DiffMark type="new" d={paths.new} />
          <DiffMark type="removed" d={paths.removed} />
        </svg>
      )}
    </div>
  )
}

const comparisonBadge = (status: string) =>
  status === 'running' ? { label: 'Comparing', kind: 'plain' as const } : reconstructionStatusBadge(status)

export default function CompareTab() {
  const selectedProjectId = useMapStore((s) => projectIdForApi(s.selectedProjectId))
  const { selectedSessionId, setSession, setTargetReconstructionId, setRequestedTab } = useMapStore()
  const { addToast } = useToast()
  const qc = useQueryClient()
  const { data: sessions = [], isLoadingError: sessionsFailed } = useSessions()
  const { data: runs = [], isLoading, isLoadingError: runsFailed } = useFinishedRuns()
  const [reconstructionAId, setReconstructionAId] = useState<number | null>(null)
  const [reconstructionBId, setReconstructionBId] = useState<number | null>(null)
  const [reconstructionCId, setReconstructionCId] = useState<number | null>(null)
  const [reconstructionDId, setReconstructionDId] = useState<number | null>(null)
  const [comparisonId, setComparisonId] = useState<number | null>(null)
  const [showNew, setShowNew] = useState(true)
  const [showRemoved, setShowRemoved] = useState(true)

  const sessionsById = useMemo(
    () => new Map(sessions.map((session) => [session.id, session.name])),
    [sessions],
  )
  const nameOf = (id: number) => sessionsById.get(id) ?? `Session ${id}`
  const sessionOf = (run: Job) => runSession(nameOf(run.session_id), run)
  const recA = runs.find((job) => job.id === reconstructionAId) ?? null
  const recB = runs.find((job) => job.id === reconstructionBId) ?? null
  const gridJobs = comparisonGridJobs(runs, [reconstructionAId, reconstructionBId, reconstructionCId, reconstructionDId])
  const { data: comparison, isLoadingError: comparisonFailed } = useComparison(comparisonId)
  const { data: diff, isLoadingError: diffFailed } = useComparisonDiff(comparisonId, comparison?.status === 'complete')
  const { data: trends, isLoading: trendsLoading, isLoadingError: trendsFailed } = useProjectTrends(selectedProjectId)

  useEffect(() => {
    if (reconstructionAId !== null) return
    const preferred = runs.find((job) => job.session_id === selectedSessionId) ?? runs[0]
    if (!preferred) return

    queueMicrotask(() => setReconstructionAId(preferred.id))
  }, [runs, reconstructionAId, selectedSessionId])

  useEffect(() => {
    if (reconstructionAId === null || reconstructionBId !== null || runs.length < 2) return
    const firstDifferent = runs.find((job) => job.id !== reconstructionAId)

    if (firstDifferent) queueMicrotask(() => setReconstructionBId(firstDifferent.id))
  }, [runs, reconstructionAId, reconstructionBId])

  const compareMutation = useMutation({
    mutationFn: () => {
      if (!recA || !recB) throw new Error('Choose two finished runs')
      return post<SessionComparison>('/comparisons', {
        session_a_id: recA.session_id,
        session_b_id: recB.session_id,
        reconstruction_a_id: recA.id,
        reconstruction_b_id: recB.id,
      })
    },
    onSuccess: (created) => {
      setComparisonId(created.id)
      addToast('Comparison started', 'success')
      void qc.invalidateQueries({ queryKey: ['comparison', created.id] })
      void qc.invalidateQueries({ queryKey: ['comparisons'] })
    },
    onError: (err: Error) => addToast(err.message, 'error'),
  })

  const { data: saved = [], isLoadingError: savedFailed, isLoading: savedLoading } = useQuery<SessionComparison[]>({
    queryKey: ['comparisons'],
    queryFn: () => get<SessionComparison[]>('/comparisons'),
    // Delete stays disabled while a job is active, so poll until it finishes.
    refetchInterval: (query) => (query.state.data?.some((row) => isLiveJobStatus(row.status)) ? 2000 : false),
  })
  const [toDelete, setToDelete] = useState<SessionComparison | null>(null)
  const deleteMutation = useMutation({
    mutationFn: (id: number) => del(`/comparisons/${id}`),
    onSuccess: (_, id) => {
      if (id === comparisonId) setComparisonId(null)
      setToDelete(null)
      void qc.invalidateQueries({ queryKey: ['comparisons'] })
      addToast('Comparison deleted', 'success')
    },
    onError: (err: Error) => addToast(err.message, 'error'),
  })

  const visibleCells = useMemo(() => visibleComparisonCells(diff, showNew, showRemoved), [diff, showNew, showRemoved])

  if (sessionsFailed || runsFailed) return <ReadError what="the runs" />

  const canCompare = !!recA && !!recB && recA.id !== recB.id
  const comparedRuns = (row: SessionComparison) =>
    `${nameOf(row.session_a_id)}, ${runTitle(row.reconstruction_a_id)}, and ${nameOf(row.session_b_id)}, ${runTitle(row.reconstruction_b_id)}`

  function openInViewer(job: Job) {
    setSession(job.session_id)
    setTargetReconstructionId(job.id)
    setRequestedTab('splat')
  }

  const chooser = (label: string, value: number | null, choose: (id: number | null) => void, optional = false) => (
    <Field label={label}>
      {(control) => (
        <select {...control} value={value ?? ''} onChange={(event) => choose(event.target.value ? Number(event.target.value) : null)}>
          {optional && <option value="">None</option>}
          {runs.map((run) => <option key={run.id} value={run.id}>{sessionOf(run)} · {runName(run)}</option>)}
        </select>
      )}
    </Field>
  )

  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      <BackLine to="projects" title="Compare" />
      <div className="fm-main">
        {/* A narrow window scrolls the table sideways, which has to be possible by keyboard too. */}
        <section className="fm-panel fm-part fm-stack" aria-label="Site trend" tabIndex={trends?.points.length ? 0 : undefined}>
          <h2>Site trend</h2>
          {selectedProjectId === null && <p className="fm-muted">Choose a project to see its sessions over time.</p>}
          {selectedProjectId !== null && trendsLoading && <p className="fm-muted">Loading…</p>}
          {trendsFailed && <ReadError what="the site trend" />}
          {trends && trends.points.length === 0 && <p className="fm-muted">This project has no sessions yet.</p>}
          {trends && trends.points.length > 0 && (
            <>
              <Table label="Sessions of this project over time" columns={['Session', 'Imported', 'Usable', 'Coverage', 'Placed', 'PSNR', 'SSIM']}>
                {trends.points.map((point) => (
                  <tr key={point.session_id}>
                    <td>{point.session_name}</td>
                    <td>{formatTrendDate(point.imported_at)}</td>
                    <td>{formatTrendPercent(point.usable_pct)}</td>
                    <td>{formatTrendPercent(point.coverage_pct)}</td>
                    <td>{point.frames_registered ?? '—'}</td>
                    <td>{formatTrendValue(point.psnr)}</td>
                    <td>{formatTrendValue(point.ssim, 3)}</td>
                  </tr>
                ))}
              </Table>
              <p className="fm-muted">— stands for a number that is not known yet.</p>
            </>
          )}
        </section>

        <section className="fm-panel fm-part fm-stack">
          <h2>Compare runs</h2>
          {isLoading && <p className="fm-muted">Loading the runs…</p>}
          {!isLoading && runs.length < 2 && <p className="fm-muted">At least two finished runs are needed.</p>}
          {runs.length >= 2 && (
            <>
              <div className="fm-two">
                {chooser('Baseline', reconstructionAId, setReconstructionAId)}
                {chooser('Updated', reconstructionBId, setReconstructionBId)}
              </div>
              <div className="fm-do">
                <Button disabled={!canCompare} loading={compareMutation.isPending} loadingLabel="Starting…" onClick={() => compareMutation.mutate()}>
                  Compare
                </Button>
                {recA && recB && recA.id === recB.id && <span className="fm-muted">Choose two different runs.</span>}
              </div>
              <div className="fm-two">
                {chooser('Third view (optional)', reconstructionCId, setReconstructionCId, true)}
                {chooser('Fourth view (optional)', reconstructionDId, setReconstructionDId, true)}
              </div>
              <p className="fm-muted">The maps of up to four runs stand side by side and move together. Only the first two are compared.</p>
              {gridJobs.length >= 2 && (
                <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))' }}>
                  {gridJobs.map((run) => (
                    <article key={run.id} className="fm-box fm-stack p-3">
                      <div>
                        <h3>{sessionOf(run)}</h3>
                        <p className="fm-muted">{runName(run)} · {countOf(run.frames_used, 'photo')}</p>
                      </div>
                      <CompareMapPane reconstructionId={run.id} sessionId={run.session_id} />
                      <Button variant="ghost" onClick={() => openInViewer(run)}>Open the scene</Button>
                    </article>
                  ))}
                </div>
              )}
            </>
          )}
        </section>

        <section className="fm-panel fm-part fm-stack">
          <h2>What changed</h2>
          <div className="fm-do">
            <p className="flex-1">{formatComparisonSummary(diff)}</p>
            <div className="flex gap-5">
              <label className="fm-tick">
                <input type="checkbox" checked={showNew} onChange={(event) => setShowNew(event.target.checked)} />
                <span className="flex items-center gap-1"><DiffKey type="new" />New</span>
              </label>
              <label className="fm-tick">
                <input type="checkbox" checked={showRemoved} onChange={(event) => setShowRemoved(event.target.checked)} />
                <span className="flex items-center gap-1"><DiffKey type="removed" />Removed</span>
              </label>
            </div>
            {comparison?.status === 'complete' && (
              <a href={apiUrl(`/comparisons/${comparison.id}/diff.geojson`)} download={`comparison_${comparison.id}.geojson`} className="fm-button">
                Download GeoJSON
              </a>
            )}
          </div>

          {comparison && comparison.status !== 'complete' && (
            <div role="status">
              <StatusBadge {...comparisonBadge(comparison.status)} />
              {comparison.error_msg && <p>{comparison.error_msg}</p>}
            </div>
          )}
          {diff && (
            <div>
              <Caution>{diff.warning}</Caution>
              <p className="fm-muted">Comparison {comparisonId} · {formatComparisonDates(diff)}</p>
            </div>
          )}
          {comparisonFailed || diffFailed ? <ReadError what="the comparison" /> : <DiffOverlay cells={visibleCells} />}
        </section>

        <section className="fm-panel fm-part">
          <h2>Saved comparisons</h2>
          {savedFailed ? <ReadError what="the saved comparisons" /> : !savedLoading && saved.length === 0 && <p className="fm-muted">None yet.</p>}
          {saved.length > 0 && (
            <Table label="Saved comparisons" columns={['Runs', 'State', '']}>
              {saved.map((row) => (
                <tr key={row.id}>
                  <td>{comparedRuns(row)}</td>
                  <td><StatusBadge {...comparisonBadge(row.status)} /></td>
                  <td>
                    <span className="flex justify-end gap-2">
                      {row.status === 'complete' && (
                        <Button variant="ghost" aria-label={`Open comparison ${row.id}`} onClick={() => setComparisonId(row.id)}>Open</Button>
                      )}
                      <Button variant="ghost" aria-label={`Delete comparison ${row.id}`} disabled={isLiveJobStatus(row.status)} onClick={() => setToDelete(row)}>
                        Delete…
                      </Button>
                    </span>
                  </td>
                </tr>
              ))}
            </Table>
          )}
        </section>
      </div>
      <ConfirmDialog
        open={toDelete !== null}
        title="Delete this comparison?"
        description={toDelete && <>{comparedRuns(toDelete)}. The runs stay. This cannot be undone.</>}
        confirmLabel="Delete comparison"
        danger
        loading={deleteMutation.isPending}
        onCancel={() => setToDelete(null)}
        onConfirm={() => { if (toDelete) deleteMutation.mutate(toDelete.id) }}
      />
    </div>
  )
}
