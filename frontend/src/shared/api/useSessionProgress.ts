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
 * Poll interval for /sessions/{id}/progress. Only keeps polling while the status is
 * 'pending' or 'running': 'unknown' and the pre-response 'undefined' stop it, so that
 * selecting a session with no in-flight import doesn't poll forever (#361). The server
 * keeps the progress in memory, so after a restart it stays 'unknown' (#507).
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

/** Looks after an import until it ends. It outlives the window, and a second one can start meanwhile.
    `onEnd` gets nothing if it could not be learned how it stands. */
export function watchImport(client: QueryClient, sessionId: number, onEnd: (end: SessionProgress | undefined) => void) {
  const observer = new QueryObserver(client, progressOptions(sessionId))
  observer.subscribe(({ data, isError, isFetching }) => {
    // One unanswered question in between ends nothing: it is asked again.
    if (isFetching || (data ? isLiveImportStatus(data.status) : !isError)) return
    observer.destroy()
    refreshPhotos(client, sessionId)
    onEnd(data)
  })
}
