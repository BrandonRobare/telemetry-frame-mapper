import type { Job, LiveJobStatus, LiveReconstructionStatus } from '../../types/api'
import type { StateKind } from '../components/Badge'
import { capital } from '../utils/capital'

// Keyed by the generated types, so a status added or removed in the backend fails the
// type check here until it is handled.
const LIVE_JOB_STATUSES: Record<LiveJobStatus, true> = { pending: true, running: true }

/** Whether a comparison, or a mesh/flythrough/semantic/ortho output, is still being made. */
export function isLiveJobStatus(status: string | null | undefined): boolean {
  return status != null && Object.hasOwn(LIVE_JOB_STATUSES, status)
}

type StatusBadge = { label: string; kind: StateKind }

export const RECONSTRUCTION_STATUS_BADGES: Record<Job['status'], StatusBadge> = {
  pending:        { label: 'Queued',        kind: 'plain' },
  running_colmap: { label: 'Aligning',      kind: 'plain' },
  running_gsplat: { label: 'Training',      kind: 'plain' },
  running_remote: { label: 'Remote worker', kind: 'plain' },
  cancelling:     { label: 'Cancelling',    kind: 'plain' },
  cancelled:      { label: 'Cancelled',     kind: 'plain' },
  complete:       { label: 'Complete',      kind: 'done' },
  failed:         { label: 'Failed',        kind: 'failed' },
  archived:       { label: 'Archived',      kind: 'plain' },
}

const DOING: Partial<Record<string, string>> = {
  pending: 'Queued',
  running_colmap: 'Aligning the photos',
  running_gsplat: 'Training the scene',
  running_remote: 'Working on the other computer',
  cancelling: 'Cancelling the run',
} satisfies Record<LiveReconstructionStatus, string>

/** What a run is doing, as a headline. */
export const runDoing = ({ status, step }: { status: string; step?: string | null }) =>
  step === COPYING ? 'Preparing the photos' : DOING[status] ?? ''

export const runTitle = (id: number) => `Run ${id}`
export const runName = ({ id, preset }: Pick<Job, 'id' | 'preset'>) => `${runTitle(id)}, ${preset}`

/** The session a run is of. A merged run has more than one. */
export const runSession = (name: string, { source_session_ids: all }: Pick<Job, 'source_session_ids'>) =>
  all && all.length > 1 ? `${name} and ${all.length - 1} more` : name

/** The step in which a run copies its photos. */
export const COPYING = 'writing workspace'

/* COLMAP names its steps for the people who made it. */
const STEPS: Partial<Record<string, string>> = {
  [COPYING]: 'Copying the photos',
  'feature extraction': 'Looking for details in each photo',
  'feature matching': 'Finding the same details in other photos',
  'bundle adjustment': 'Working out where each photo was taken',
  'model conversion': 'Saving the positions',
  'colmap complete': 'Saving the positions',
  training: 'Starting',
  'loading COLMAP model': 'Loading the placed photos',
  'exporting splat PLY': 'Saving the scene',
}

/** What a run says it is doing: "training 775/1250" is "Iteration 775 of 1250". */
export const stepText = (step: string) =>
  STEPS[step] ?? capital(step).replace(/^(?:Iter|Training) (\d+)\/(\d+)$/, 'Iteration $1 of $2')

/** "42 s", "9 min", "1 h 20 min" */
export function formatSeconds(seconds: number): string {
  const sec = Math.max(0, Math.round(seconds))
  if (sec < 60) return `${sec} s`
  const min = Math.round(sec / 60)
  return [min >= 60 && `${Math.floor(min / 60)} h`, min % 60 > 0 && `${min % 60} min`].filter(Boolean).join(' ')
}

/** Time from start to end, or to now while the job is still running. */
export const formatDuration = (start: string, end: string | null) =>
  formatSeconds(((end ? Date.parse(end) : Date.now()) - Date.parse(start)) / 1000)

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
