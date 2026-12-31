import type { Job } from '../../types/api'
import { ALIGNMENT_ONLY_MESSAGE, hasScene } from '../pipeline/stages'
import { useMapStore } from '../stores/mapStore'
import type { ToastAction, ToastType } from '../hooks/useToast'
import { isLiveReconstructionStatus } from '../api/reconstructionStatusEvents'
import { RECONSTRUCTION_STATUS_BADGES, runSession } from '../jobs/status'
import { capital } from '../utils/capital'
import { countOf } from '../utils/count'

export type JobOutcome = 'succeeded' | 'failed' | 'cancelled'

export interface JobTransition {
  job: Job
  outcome: JobOutcome
}

export interface JobNotificationContent {
  title: string
  body: string
  toastType: ToastType
  action?: ToastAction
}

/** Snapshot job id → status, for diffing against the next poll/SSE update. */
export function nextStatusMap(jobs: readonly Job[]): Map<number, Job['status']> {
  return new Map(jobs.map((job) => [job.id, job.status]))
}

function outcomeFor(status: Job['status']): JobOutcome | null {
  if (status === 'complete') return 'succeeded'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'
  return null
}

/**
 * Diff the previous status snapshot against the current job list and return
 * jobs that transitioned from a live status (pending/running/cancelling) to a
 * terminal one. Jobs first seen already terminal never fire — this prevents a
 * notification storm on initial load or after a page refresh.
 */
export function detectJobTransitions(
  previous: ReadonlyMap<number, Job['status']>,
  jobs: readonly Job[]
): JobTransition[] {
  const transitions: JobTransition[] = []
  for (const job of jobs) {
    const before = previous.get(job.id)
    if (before === undefined || !isLiveReconstructionStatus(before)) continue
    const outcome = outcomeFor(job.status)
    if (outcome) transitions.push({ job, outcome })
  }
  return transitions
}

/** What the page title says of the run being worked on, or else of a queued one. */
export function liveRunTitle(jobs: readonly Job[]): string | null {
  const live = jobs.filter((job) => isLiveReconstructionStatus(job.status))
  const job = live.find((j) => j.status !== 'pending') ?? live[0]
  if (!job) return null
  const { label } = RECONSTRUCTION_STATUS_BADGES[job.status]
  return job.status === 'pending' ? label : `${Math.floor(job.progress_pct)}% ${label}`
}

/**
 * Desktop (browser) notifications fire only when the tab is hidden — the
 * in-app toast already covers the focused case — and only with permission
 * already granted. `permission` is undefined when the Notification API is
 * unavailable, which degrades to no desktop notification.
 */
export function shouldShowDesktopNotification(
  documentHidden: boolean,
  permission: NotificationPermission | undefined
): boolean {
  return documentHidden && permission === 'granted'
}

const openActivity: ToastAction = { label: 'Open Activity', onClick: () => useMapStore.getState().setRequestedTab('jobs') }

export function formatJobNotification(job: Job, outcome: JobOutcome, session: string): JobNotificationContent {
  const label = `${runSession(session, job)}: run ${job.id}`
  const context = `${capital(job.preset)}, ${countOf(job.frames_used, 'photo')}.`
  if (outcome === 'succeeded') {
    if (!hasScene(job)) {
      return {
        title: label,
        body: ALIGNMENT_ONLY_MESSAGE,
        toastType: 'info',
        action: openActivity,
      }
    }
    const leftOut = job.sessions_left_out?.length ?? 0
    if (leftOut > 0) {
      return {
        title: `${label} partly complete`,
        body: `No photo from ${leftOut === 1 ? '1 of the sessions' : `${leftOut} of the sessions`} was placed. See Reconstruct.`,
        toastType: 'info',
      }
    }
    return { title: `${label} complete`, body: context, toastType: 'success' }
  }
  if (outcome === 'failed') {
    const reason = job.error_msg?.trim()
    return {
      title: `${label} failed`,
      body: reason ? `${context} ${reason}` : context,
      toastType: 'error',
      action: openActivity,
    }
  }
  return { title: `${label} cancelled`, body: context, toastType: 'info' }
}
