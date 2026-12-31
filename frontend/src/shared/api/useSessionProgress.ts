import { type QueryClient, QueryObserver, queryOptions, useQuery } from '@tanstack/react-query'
import { get } from './client'

import type { SessionProgress } from '../../types/api'

export type { SessionProgress } from '../../types/api'
export type SessionProgressStatus = SessionProgress['status']

const LIVE_STATUSES = new Set<SessionProgressStatus>(['pending', 'running'])

export function isLiveImportStatus(status: SessionProgressStatus | undefined): boolean {
  return status !== undefined && LIVE_STATUSES.has(status)
}

/**
 * Poll interval for /sessions/{id}/progress when watching an arbitrary selected
 * session (not necessarily one this browser tab just started importing). Only
 * keeps polling while the status is actively 'pending' or 'running' — unlike the
 * import-modal's own progress poll (see importProgress.ts), 'unknown' and the
 * pre-response 'undefined' state stop polling here so that selecting a session
 * with no in-flight import doesn't poll forever (#361).
 */
export function sessionProgressRefetchInterval(
  status: SessionProgressStatus | undefined
): number | false {
  return isLiveImportStatus(status) ? 1500 : false
}

function progressOptions(sessionId: number | null) {
  return queryOptions({
    queryKey: ['session-progress', sessionId],
    queryFn: async ({ client, queryKey }) => {
      const progress = await get<SessionProgress>(`/sessions/${sessionId}/progress`)
      const before = client.getQueryData<SessionProgress>(queryKey)
      // Here and not in a component, so that it happens once however many screens are watching.
      if (isLiveImportStatus(before?.status) && !isLiveImportStatus(progress?.status)) refreshPhotos(client, sessionId!)
      return progress
    },
    enabled: sessionId !== null,
    refetchInterval: (query) => sessionProgressRefetchInterval(query.state.data?.status),
  })
}

export function useSessionProgress(sessionId: number | null) {
  return useQuery(progressOptions(sessionId))
}

export function refreshPhotos(client: QueryClient, sessionId: number) {
  // A first request still in flight could otherwise satisfy the refetch with pre-import data.
  void client.cancelQueries({ queryKey: ['session', sessionId] })
  void client.invalidateQueries({ queryKey: ['session', sessionId] })
  void client.invalidateQueries({ queryKey: ['sessions'] })
  void client.invalidateQueries({ queryKey: ['images', sessionId] })
  void client.invalidateQueries({ queryKey: ['footprints', sessionId] })
}

// Uploads outlive the dialog, and a second one can start while the first is still importing.
export function watchBrowserImport(client: QueryClient, sessionId: number) {
  const observer = new QueryObserver(client, progressOptions(sessionId))
  observer.subscribe(({ data, isError, isFetching }) => {
    if (isFetching || (!isError && (!data || isLiveImportStatus(data.status)))) return
    observer.destroy()
    refreshPhotos(client, sessionId)
  })
}
