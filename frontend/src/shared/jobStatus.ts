import type { ComponentProps } from 'react'
import type { Job, LiveJobStatus } from '../types/api'
import type { Badge } from './components/Badge'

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

/** Old rows can hold a status that is no longer in use; those show as they are. */
export function reconstructionStatusBadge(status: string): StatusBadge {
  return RECONSTRUCTION_STATUS_BADGES[status as Job['status']] ?? { label: status, color: 'muted' }
}
