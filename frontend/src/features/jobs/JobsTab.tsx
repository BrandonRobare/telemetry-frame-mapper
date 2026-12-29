import ReadError from '../../shared/components/ReadError'
import { Fragment, useCallback, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import { useMapStore } from '../../shared/stores/mapStore'
import { usePipelineStatus } from '../../shared/pipeline/usePipelineStatus'
import { SessionStateLine } from '../../shared/pipeline/SessionStateLine'
import {
  isLiveReconstructionStatus,
  useReconstructionStatusEvents,
} from '../../shared/api/reconstructionStatusEvents'
import { RECONSTRUCTION_STATUS_BADGES, formatDuration, jobEta, reconstructionStatusBadge } from '../../shared/jobs/status'
import type { Job, SystemResources, SystemTool, WorkflowStatus } from '../../types/api'
import { SkeletonRow } from '../../shared/components/Skeleton'
import TabHeader from '../../shared/components/TabHeader'
import { Button } from '../../shared/components/Button'
import { StatusBadge } from '../../shared/components/Badge'
import { Progress } from '../../shared/components/Progress'
import { Table } from '../../shared/components/Table'
import { useToast } from '../../shared/hooks/useToast'
import TeslaBuilds from '../tesla/TeslaBuilds'
import { useTeslaBuilds } from '../tesla/useTeslaScenes'
import { ReconstructionLog } from './ReconstructionLog'
import { RunDetails } from './RunDetails'
import { formatEffectiveSplatSettings, formatInstallCommands } from './systemHealth'

const HISTORY_PAGE_SIZE = 10
// `/jobs/` has no search parameter, so a search can only see what the client
// loaded. Pull one wide window instead of a single page — 200 is the `le=200`
// ceiling on the endpoint's `limit`.
const HISTORY_SEARCH_LIMIT = 200
type JobStatusFilter = 'all' | Job['status']

function jobsPath(skip: number, limit: number, status: JobStatusFilter) {
  const params = new URLSearchParams({ skip: String(skip), limit: String(limit) })
  if (status !== 'all') params.set('status', status)
  return `/jobs/?${params.toString()}`
}

function useJobs(
  skip = 0,
  limit = 50,
  status: JobStatusFilter = 'all',
  sseConnectedIds: ReadonlySet<number> = new Set()
) {
  return useQuery<Job[]>({
    queryKey: ['jobs', skip, limit, status],
    queryFn: () => get<Job[]>(jobsPath(skip, limit, status)),
    refetchInterval: (query) => {
      const jobs = query.state.data ?? []
      const needsPollingFallback = jobs.some((j) =>
        isLiveReconstructionStatus(j.status) && !sseConnectedIds.has(j.id)
      )
      return needsPollingFallback ? 3000 : 30_000
    },
  })
}

function useSystemResources() {
  return useQuery<SystemResources>({
    queryKey: ['system-resources'],
    queryFn: () => get<SystemResources>('/system/resources'),
    refetchInterval: 3000,
  })
}

function ResourceBar() {
  const { data: res } = useSystemResources()
  if (!res) return <div style={{ height: 33, borderBottom: '1px solid var(--border)', flexShrink: 0 }} />
  const ramPct = ((res.ram_used_gb / res.ram_total_gb) * 100).toFixed(0)
  const diskPct = ((res.disk_used_gb / res.disk_total_gb) * 100).toFixed(0)
  return (
    <>
      <div
        style={{
          display: 'flex', gap: 20, padding: '7px 16px',
          background: 'var(--surface)', borderBottom: '1px solid var(--border)',
          fontSize: 11, color: 'var(--text-muted)', alignItems: 'center', flexShrink: 0,
        }}
      >
        <span>CPU <strong style={{ color: 'var(--text)' }}>{res.cpu_pct.toFixed(0)}%</strong></span>
        <span>
          RAM{' '}
          <strong style={{ color: 'var(--text)' }}>{res.ram_used_gb.toFixed(1)}</strong>
          {' / '}{res.ram_total_gb.toFixed(0)} GB ({ramPct}%)
        </span>
        {res.gpu_pct != null && (
          <span>GPU <strong style={{ color: 'var(--success)' }}>{res.gpu_pct.toFixed(0)}%</strong></span>
        )}
        {res.vram_used_gb != null && res.vram_total_gb != null && (
          <span>
            VRAM{' '}
            <strong style={{ color: 'var(--success)' }}>{res.vram_used_gb.toFixed(1)}</strong>
            {' / '}{res.vram_total_gb.toFixed(0)} GB
          </span>
        )}
        {res.gpu_name && <span title={res.gpu_name}>GPU {res.gpu_name}</span>}
        <span style={{ marginLeft: 'auto' }}>Disk {diskPct}% used</span>
      </div>
      <SystemHealthDashboard resources={res} />
    </>
  )
}

function ToolStatusCard({ tool }: { tool: SystemTool }) {
  const { addToast } = useToast()
  const installText = formatInstallCommands(tool.install_commands)
  const canCopyInstall = !tool.available && installText.length > 0
  async function copyInstallCommands() {
    try {
      await navigator.clipboard.writeText(installText)
      addToast(`${tool.label} install commands copied`, 'success')
    } catch {
      addToast(`Failed to copy ${tool.label} install commands`, 'error')
    }
  }

  return (
    <div
      style={{
        minWidth: 0, padding: 10, borderRadius: 'var(--radius-md)',
        border: '1px solid var(--border)', background: 'var(--surface)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <span className="text-xs font-semibold" style={{ color: 'var(--text)' }}>{tool.label}</span>
        <span style={{ marginLeft: 'auto' }}>
          <StatusBadge color={tool.available ? 'sage' : 'red'} label={tool.available ? 'Available' : 'Unavailable'} />
        </span>
      </div>
      <div style={{ color: 'var(--text-muted)', fontSize: 11, lineHeight: 1.5, overflowWrap: 'anywhere' }}>
        <div title={tool.path ?? undefined} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          Path: {tool.path ?? 'Not found'}
        </div>
        <div title={tool.version ?? undefined} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          Version: {tool.version ?? 'Unknown'}
        </div>
        {tool.error && <div style={{ color: 'var(--danger)' }}>Error: {tool.error}</div>}
        {!tool.available && tool.install_hint && <div>{tool.install_hint}</div>}
      </div>
      {canCopyInstall && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => { void copyInstallCommands() }}
          style={{
            marginTop: 8,
            padding: '4px 8px',
          }}
        >
          Copy install
        </Button>
      )}
    </div>
  )
}

function WorkflowStatusPill({ workflow }: { workflow: WorkflowStatus }) {
  const missing = workflow.missing.length
  const state = workflow.available ? 'ready' : missing > 0 ? `${missing} missing` : 'unavailable'
  return (
    <StatusBadge
      color={workflow.available ? 'sage' : 'muted'}
      label={`${workflow.label}: ${state}`}
      title={missing > 0 ? `Missing: ${workflow.missing.join(', ')}` : undefined}
    />
  )
}

function formatAcceleratorStatus(resources: SystemResources): string {
  const { accelerator } = resources
  const backend = accelerator.splat_backend === 'cuda_gsplat'
    ? 'CUDA gsplat ready'
    : accelerator.splat_backend === 'metal_msplat'
      ? 'Metal msplat ready'
      : 'No splat backend'
  return `${accelerator.description} · ${accelerator.device} · ${backend}`
}

function SystemHealthDashboard({ resources }: { resources: SystemResources }) {
  return (
    <section
      style={{
        padding: '12px 16px', borderBottom: '1px solid var(--border)', background: 'var(--surface-2)',
        flexShrink: 0,
      }}
      aria-label="System health dashboard"
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10, flexWrap: 'wrap' }}>
        <h2 className="text-sm font-semibold" style={{ color: 'var(--text)', margin: 0, marginRight: 'auto' }}>
          System Health
        </h2>
        <span
          className="text-xs"
          style={{ color: resources.accelerator.splat_backend_available ? 'var(--success)' : 'var(--text-muted)' }}
        >
          {formatAcceleratorStatus(resources)}
        </span>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
        {resources.workflows.map((workflow) => (
          <WorkflowStatusPill key={workflow.key} workflow={workflow} />
        ))}
      </div>
      <div
        style={{
          display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 8,
        }}
      >
        {resources.tools.map((tool) => <ToolStatusCard key={tool.key} tool={tool} />)}
      </div>
    </section>
  )
}

export default function JobsTab() {
  const [historyPage, setHistoryPage] = useState(0)
  const [statusFilter, setStatusFilter] = useState<JobStatusFilter>('all')
  const [search, setSearch] = useState('')
  const [sseConnectedIds, setSseConnectedIds] = useState<ReadonlySet<number>>(new Set())
  const searchNeedle = search.trim().toLowerCase()
  const { data: activeJobs, isLoading: isLoadingActive, isLoadingError: activeFailed } = useJobs(0, 50, 'all', sseConnectedIds)
  // A search loads one window from the top of history and pages through it
  // client-side. Filtering a single ten-row page reported "no match" for jobs
  // that were only a page away.
  const { data: historyJobs, isLoading: isLoadingHistory, isLoadingError: historyFailed } = useJobs(
    searchNeedle ? 0 : historyPage * HISTORY_PAGE_SIZE,
    searchNeedle ? HISTORY_SEARCH_LIMIT : HISTORY_PAGE_SIZE + 1,
    statusFilter,
    sseConnectedIds
  )
  useReconstructionStatusEvents(activeJobs, setSseConnectedIds)
  const isLoading = isLoadingActive && isLoadingHistory
  const selectedSessionId = useMapStore((s) => s.selectedSessionId)
  const sessionStatus = usePipelineStatus(selectedSessionId)
  const { data: builds = [], isLoadingError: buildsFailed, isLoading: buildsLoading } = useTeslaBuilds()
  const [openId, setOpenId] = useState<number | null>(null)
  const [startedId, setStartedId] = useState<number | null>(null)
  // A restart is clicked down in History; bring the new run's card into view.
  const showStarted = useCallback((card: HTMLElement | null) => card?.scrollIntoView?.({ block: 'nearest' }), [])

  if (isLoading) {
    return (
      <div className="flex flex-col flex-1 overflow-hidden">
        <h1 className="sr-only">Activity</h1>
        <div className="flex-1 overflow-y-auto p-6">
          <div className="mx-auto" style={{ maxWidth: 800, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {Array.from({ length: 4 }).map((_, i) => (
              <SkeletonRow key={i} />
            ))}
          </div>
        </div>
      </div>
    )
  }

  const activeList = activeJobs ?? []
  const historyPageJobs = historyJobs ?? []

  // Rendered inside the layout rather than returned early: System Health lives in
  // <ResourceBar />, and it is the only place showing whether ffmpeg/exiftool/
  // COLMAP/torch/gsplat were found, plus the install commands. Returning early
  // here hid the first-run diagnostic screen until after a job had succeeded —
  // exactly when it is no longer needed.
  const readFailed = activeFailed || historyFailed || buildsFailed
  const noRuns =
    activeList.length === 0 && historyPageJobs.length === 0 && !searchNeedle && statusFilter === 'all'

  const running = activeList.filter((j) => isLiveReconstructionStatus(j.status))
  const matchingHistory = historyPageJobs
    .filter((j) => !isLiveReconstructionStatus(j.status))
    .filter((job) => {
      if (!searchNeedle) return true
      return [
        String(job.id),
        job.status,
        String(job.session_id),
        job.preset,
        job.step,
        job.error_msg ?? '',
      ].some((value) => value.toLowerCase().includes(searchNeedle))
    })
  // Without a search the server already returned exactly this page; with one it
  // returned the whole window, so slice the page out of the matches.
  const pageStart = searchNeedle ? historyPage * HISTORY_PAGE_SIZE : 0
  const done = matchingHistory.slice(pageStart, pageStart + HISTORY_PAGE_SIZE)
  const hasNextHistoryPage = searchNeedle
    ? matchingHistory.length > pageStart + HISTORY_PAGE_SIZE
    : historyPageJobs.length > HISTORY_PAGE_SIZE
  // A window short of the cap holds every history row, so "no match" is the
  // whole truth. A full one means older jobs went unsearched — say so.
  const searchIsScoped = Boolean(searchNeedle) && historyPageJobs.length >= HISTORY_SEARCH_LIMIT

  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      <TabHeader
        title="Activity"
        description="Every reconstruction job across all sessions, with live system resources."
      />
      <div className="flex-1 overflow-y-auto p-6" style={{ color: 'var(--text)' }}>
        <div className="mx-auto" style={{ maxWidth: 800 }}>

        {selectedSessionId !== null && (
          <p className="text-xs" style={{ color: 'var(--text-muted)', marginTop: 0 }}>
            Selected session: <SessionStateLine status={sessionStatus} />
          </p>
        )}

        {readFailed && <ReadError />}
        {noRuns && builds.length === 0 && !readFailed && !isLoadingActive && !isLoadingHistory && !buildsLoading && (
          <div
            className="flex items-center justify-center"
            style={{ color: 'var(--text-muted)', padding: '48px 0' }}
          >
            No jobs yet.{selectedSessionId === null && ' Start a reconstruction from Reconstruct.'}
          </div>
        )}

        <TeslaBuilds builds={builds} />

        {running.length > 0 && (
          <section style={{ marginBottom: 24 }}>
            <h2 className="text-sm font-semibold" style={{ color: 'var(--text)', marginBottom: 12 }}>
              Active ({running.length})
            </h2>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {running.map((job) => {
                const s = reconstructionStatusBadge(job.status)
                const eta = jobEta(job)
                return (
                  <div
                    key={job.id}
                    ref={job.id === startedId ? showStarted : undefined}
                    style={{
                      background: 'var(--surface)',
                      border: '1px solid var(--accent)',
                      borderRadius: 'var(--radius-md)', padding: '14px 16px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                      <span className="text-xs" style={{ color: 'var(--text-muted)' }}>#{job.id}</span>
                      <StatusBadge {...s} />
                      <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                        Session {job.session_id} · {job.preset} · {job.frames_used} frames
                      </span>
                      {job.started_at && (
                        <span className="text-xs" style={{ color: 'var(--text-muted)', marginLeft: 'auto' }}>
                          {formatDuration(job.started_at, null)}
                        </span>
                      )}
                    </div>
                    {job.effective_splat_settings && (
                      <p className="text-xs" style={{ color: 'var(--text-muted)', margin: '0 0 8px' }}>
                        {formatEffectiveSplatSettings(job.effective_splat_settings)}
                      </p>
                    )}
                    <Progress label={`Job #${job.id} progress`} value={job.progress_pct} />
                    <p className="text-xs" style={{ color: 'var(--text-muted)', marginTop: 6, marginBottom: 0 }}>
                      {job.progress_pct.toFixed(1)}% · {job.step || 'Initializing…'}
                      {eta && ` · ${eta}`}
                    </p>
                    <ReconstructionLog recId={job.id} />
                  </div>
                )
              })}
            </div>
          </section>
        )}

        <section style={noRuns || historyFailed ? { display: 'none' } : undefined}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap' }}>
            <h2 className="text-sm font-semibold" style={{ color: 'var(--text)', margin: 0, marginRight: 'auto' }}>
              History
            </h2>
            <input
              aria-label="Search job history"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value)
                setHistoryPage(0)
              }}
              placeholder="Search jobs…"
              style={{
                minWidth: 180, padding: '6px 8px', borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)',
                fontSize: 12,
              }}
            />
            <select
              aria-label="Filter job history by status"
              value={statusFilter}
              onChange={(event) => {
                setStatusFilter(event.target.value as JobStatusFilter)
                setHistoryPage(0)
              }}
              style={{
                padding: '6px 8px', borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)',
                fontSize: 12,
              }}
            >
              <option value="all">All statuses</option>
              {/* History never lists live jobs, so their statuses would always match nothing. */}
              {(Object.keys(RECONSTRUCTION_STATUS_BADGES) as Job['status'][])
                .filter((status) => !isLiveReconstructionStatus(status))
                .map((status) => (
                  <option key={status} value={status}>{RECONSTRUCTION_STATUS_BADGES[status].label}</option>
                ))}
            </select>
          </div>
          {done.length === 0 ? (
            <div style={{ padding: '16px 10px', color: 'var(--text-muted)', fontSize: 13 }}>
              {/* Widening the window for a search refetches; without this the
                  panel flashes a "no match" that is not yet true. */}
              {isLoadingHistory
                ? 'Loading…'
                : 'No history jobs match the current search and status filter.'}
            </div>
          ) : (
            <Table label="Job history" columns={['#', 'Status', 'Session', 'Preset', 'Frames', 'Duration', 'Step / Error']}>
              {done.map((job) => {
                const expandable = job.status === 'failed' || job.status === 'cancelled'
                const open = openId === job.id
                return (
                <Fragment key={job.id}>
                <tr>
                  <td>
                    {expandable ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-expanded={open}
                        aria-controls={open ? `job-${job.id}-details` : undefined}
                        aria-label={`Details for job #${job.id}`}
                        style={{ whiteSpace: 'nowrap' }}
                        onClick={() => setOpenId(open ? null : job.id)}
                      >
                        {open ? '▾' : '▸'} {job.id}
                      </Button>
                    ) : job.id}
                  </td>
                  <td><StatusBadge {...reconstructionStatusBadge(job.status, job.sessions_left_out)} /></td>
                  <td>{job.session_id}</td>
                  <td>
                    <div>{job.preset}</div>
                    {job.effective_splat_settings && (
                      <div className="text-xs" style={{ marginTop: 2 }}>
                        {formatEffectiveSplatSettings(job.effective_splat_settings)}
                      </div>
                    )}
                  </td>
                  <td>{job.frames_used}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {job.started_at ? formatDuration(job.started_at, job.completed_at) : '—'}
                  </td>
                  <td
                    style={{
                      color: job.status === 'failed' ? 'var(--danger)' : undefined,
                      maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    }}
                  >
                    {job.error_msg ?? job.step ?? '—'}
                  </td>
                </tr>
                {open && expandable && (
                  <tr id={`job-${job.id}-details`}>
                    <td colSpan={7}><RunDetails job={job} onStarted={setStartedId} /></td>
                  </tr>
                )}
                </Fragment>
                )
              })}
            </Table>
          )}
          {searchIsScoped && (
            <p className="text-xs" style={{ color: 'var(--text-muted)', margin: '8px 10px 0' }}>
              Search covers the {HISTORY_SEARCH_LIMIT} most recent jobs.
            </p>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, color: 'var(--text-muted)', fontSize: 12 }}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={historyPage === 0}
              onClick={() => setHistoryPage((page) => Math.max(0, page - 1))}
              style={{ padding: '5px 10px', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border)' }}
            >
              Previous
            </Button>
            <span>Page {historyPage + 1}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!hasNextHistoryPage}
              onClick={() => setHistoryPage((page) => page + 1)}
              style={{ padding: '5px 10px', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border)' }}
            >
              Next
            </Button>
          </div>
        </section>

        <div style={{ marginTop: 24 }}>
          <ResourceBar />
        </div>
      </div>
    </div>
    </div>
  )
}
