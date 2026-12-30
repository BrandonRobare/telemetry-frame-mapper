import type { Job, LiveJobStatus } from '../../types/api'
import type { StateKind } from '../components/Badge'

// Keyed by the generated types, so a status added or removed in the backend fails the
// type check here until it is handled.
const LIVE_JOB_STATUSES: Record<LiveJobStatus, true> = { pending: true, running: true }

/** Whether a comparison, or a mesh/flythrough/semantic/ortho output, is still being made. */
export function isLiveJobStatus(status: string | null | undefined): boolean {
  return status != null && Object.hasOwn(LIVE_JOB_STATUSES, status)
}

type StatusBadge = { label: string; kind: StateKind }

export const RECONSTRUCTION_STATUS_BADGES: Record<Job['status'], StatusBadge> = {
  pending:        { label: 'Pending',    kind: 'plain' },
  running_colmap: { label: 'COLMAP',     kind: 'plain' },
  running_gsplat: { label: 'Gaussian',   kind: 'plain' },
  running_remote: { label: 'Remote',     kind: 'plain' },
  cancelling:     { label: 'Cancelling', kind: 'plain' },
  cancelled:      { label: 'Cancelled',  kind: 'plain' },
  complete:       { label: 'Complete',   kind: 'done' },
  failed:         { label: 'Failed',     kind: 'failed' },
  archived:       { label: 'Archived',   kind: 'plain' },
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

export const runTitle = (id: number) => `Run ${id}`
export const runName = ({ id, preset }: Pick<Job, 'id' | 'preset'>) => `${runTitle(id)}, ${preset}`

/** Time from start to end, or to now while the job is still running. */
export function formatDuration(start: string, end: string | null): string {
  const startMs = new Date(start).getTime()
  const endMs = end ? new Date(end).getTime() : Date.now()
  const sec = Math.max(0, Math.round((endMs - startMs) / 1000))
  if (sec < 60) return `${sec}s`
  if (sec >= 3600) return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`
  return `${Math.floor(sec / 60)}m ${sec % 60}s`
}

/** The words every screen uses for the check before a run. */
export function checkBadge(safe: string | null | undefined): StatusBadge {
  if (safe === 'yes') return { label: 'No problem found', kind: 'done' }
  if (safe === 'caution') return { label: 'Check this', kind: 'caution' }
  return { label: 'Problem found', kind: 'failed' }
}

/** Old rows can hold a status that is no longer in use; those show as they are. */
export function reconstructionStatusBadge(status: string, sessionsLeftOut: readonly number[] = []): StatusBadge {
  if (status === 'complete' && sessionsLeftOut.length > 0) return { label: 'Partly complete', kind: 'caution' }
  return RECONSTRUCTION_STATUS_BADGES[status as Job['status']] ?? { label: status, kind: 'plain' }
}
