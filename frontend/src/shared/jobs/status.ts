import type { ComponentProps } from 'react'
import type { Job, LiveJobStatus } from '../../types/api'
import type { Badge } from '../components/Badge'
import { isLiveReconstructionStatus } from '../api/reconstructionStatusEvents'
import { formatEta } from '../time'

// Keyed by the generated types, so a status added or removed in the backend fails the
// type check here until it is handled.
const LIVE_JOB_STATUSES: Record<LiveJobStatus, true> = { pending: true, running: true }

/** Whether a comparison, or a mesh/flythrough/semantic/ortho output, is still being made. */
export function isLiveJobStatus(status: string | null | undefined): boolean {
  return status != null && Object.hasOwn(LIVE_JOB_STATUSES, status)
}

type StatusBadge = { label: string; color: ComponentProps<typeof Badge>['color'] }

export const RECONSTRUCTION_STATUS_BADGES: Record<Job['status'], StatusBadge> = {
  pending:        { label: 'Pending',    color: 'tan' },
  running_colmap: { label: 'COLMAP',     color: 'amber' },
  running_gsplat: { label: 'Gaussian',   color: 'terracotta' },
  running_remote: { label: 'Remote',     color: 'terracotta' },
  cancelling:     { label: 'Cancelling', color: 'amber' },
  cancelled:      { label: 'Cancelled',  color: 'muted' },
  complete:       { label: 'Complete',   color: 'sage' },
  failed:         { label: 'Failed',     color: 'red' },
  archived:       { label: 'Archived',   color: 'muted' },
}

/** The longer wording, for views that say what a job is doing. */
export const RECONSTRUCTION_ACTIVITY_LABELS: Record<Job['status'], string> = {
  pending: 'Queued',
  running_colmap: 'Aligning',
  running_gsplat: 'Training',
  running_remote: 'Remote worker',
  cancelling: 'Cancelling',
  cancelled: 'Cancelled',
  complete: 'Complete',
  failed: 'Failed',
  archived: 'Archived',
}

/** Headline for a running job's card. Statuses left out show the job's own step text. */
export const RECONSTRUCTION_STEP_LABELS: Partial<Record<Job['status'], string>> = {
  pending: 'Queued…',
  running_colmap: 'COLMAP: feature extraction & matching',
  running_gsplat: 'Gaussian Splatting',
}

/** Time from start to end, or to now while the job is still running. */
export function formatDuration(start: string, end: string | null): string {
  const startMs = new Date(start).getTime()
  const endMs = end ? new Date(end).getTime() : Date.now()
  const sec = Math.round((endMs - startMs) / 1000)
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)}m ${sec % 60}s`
}

/** Time remaining, only for a run that is still being worked on: not one that has stopped or is stopping. */
export function jobEta(job: Pick<Job, 'status' | 'started_at' | 'progress_pct'>): string | null {
  if (!isLiveReconstructionStatus(job.status) || job.status === 'cancelling') return null
  return formatEta(job.started_at, job.progress_pct)
}

/** Old rows can hold a status that is no longer in use; those show as they are. */
export function reconstructionStatusBadge(status: string, sessionsLeftOut: readonly number[] = []): StatusBadge {
  if (status === 'complete' && sessionsLeftOut.length > 0) return { label: 'Partly complete', color: 'amber' }
  return RECONSTRUCTION_STATUS_BADGES[status as Job['status']] ?? { label: status, color: 'muted' }
}
