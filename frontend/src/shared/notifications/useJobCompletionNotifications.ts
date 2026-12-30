import { useEffect, useRef } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { get } from '../api/client'
import { isLiveReconstructionStatus } from '../api/reconstructionStatusEvents'
import { useToast } from '../hooks/useToast'
import type { Job, Session } from '../../types/api'
import {
  detectJobTransitions,
  formatJobNotification,
  liveRunTitle,
  nextStatusMap,
  shouldShowDesktopNotification,
  type JobNotificationContent,
} from './jobNotifications'

const APP_TITLE = 'Telemetry Frame Mapper'

function setPageTitle(news: string | null) {
  document.title = news ? `${news} · ${APP_TITLE}` : APP_TITLE
}

function desktopNotify(content: JobNotificationContent) {
  // Degrade silently: no Notification API, no permission, or a construction
  // error (e.g. some platforms require a service worker) all just skip.
  try {
    if (typeof Notification === 'undefined') return
    if (!shouldShowDesktopNotification(document.hidden, Notification.permission)) return
    new Notification(content.title, { body: content.body })
  } catch {
    /* ignore */
  }
}

/** The end of a run is news even if its session cannot be read. */
const sessionName = (client: QueryClient, id: number) =>
  client.fetchQuery({ queryKey: ['session', id], queryFn: () => get<Session>(`/sessions/${id}`), staleTime: 30_000 })
    .then((session) => session.name, () => `Session ${id}`)

function requestPermissionForLiveJobs(jobs: Job[], alreadyAsked: { current: boolean }) {
  try {
    if (typeof Notification === 'undefined') return
    if (Notification.permission !== 'default' || alreadyAsked.current) return
    if (!jobs.some((j) => isLiveReconstructionStatus(j.status))) return
    alreadyAsked.current = true
    void Notification.requestPermission()
  } catch {
    /* ignore */
  }
}

/**
 * App-shell hook (issue #380): watches the shared `['jobs']` query — kept
 * fresh by usePipelineStatus polling and the reconstruction SSE stream — and
 * fires an in-app toast plus, when the tab is hidden and permission is
 * granted, a browser desktop notification whenever a job transitions from a
 * live status to complete/failed/cancelled. The page title shows the progress, and
 * how a run ended until the tab is looked at.
 */
export function useJobCompletionNotifications() {
  const client = useQueryClient()
  const addToast = useToast((s) => s.addToast)
  const previousStatuses = useRef<Map<number, Job['status']> | null>(null)
  const permissionAsked = useRef(false)
  const unseenEnd = useRef<string | null>(null)

  // Same key + fetch as usePipelineStatus; react-query dedupes the observers,
  // so this adds no extra polling while jobs run.
  const { data: jobs } = useQuery<Job[]>({
    queryKey: ['jobs'],
    queryFn: () => get<Job[]>('/jobs/'),
    refetchInterval: (q) => {
      const js = (q.state.data ?? []) as Job[]
      return js.some((j) => isLiveReconstructionStatus(j.status)) ? 3000 : false
    },
    // Nobody else polls a hidden tab, and its title must still change when the run ends.
    refetchIntervalInBackground: true,
  })

  useEffect(() => {
    const seen = () => {
      if (document.hidden || !unseenEnd.current) return
      unseenEnd.current = null
      setPageTitle(null)
    }
    document.addEventListener('visibilitychange', seen)
    return () => document.removeEventListener('visibilitychange', seen)
  }, [])

  useEffect(() => {
    if (!jobs) return
    const live = liveRunTitle(jobs)
    if (live) unseenEnd.current = null
    setPageTitle(live ?? unseenEnd.current)
    const previous = previousStatuses.current
    previousStatuses.current = nextStatusMap(jobs)
    // First snapshot (page load / refresh): record statuses, never notify.
    if (!previous) return

    requestPermissionForLiveJobs(jobs, permissionAsked)

    for (const { job, outcome } of detectJobTransitions(previous, jobs)) {
      void sessionName(client, job.session_id).then((name) => {
        const content = formatJobNotification(job, outcome, name)
        addToast(`${content.title}. ${content.body}`, content.toastType, content.action)
        desktopNotify(content)
        if (document.hidden && !live) {
          unseenEnd.current = content.title
          setPageTitle(content.title)
        }
      })
    }
  }, [jobs, addToast, client])
}
