import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useState, useEffect } from 'react'
import { get, post, patch } from './client'
import { importProgressRefetchInterval } from './importProgress'
import { useToast } from '../hooks/useToast'
import { refreshPhotos } from './useSessionProgress'
import type { FlightSyncResult, Image, ListedSession, Session } from '../../types/api'

export function useRunCoverage() {
  const qc = useQueryClient()
  const { addToast } = useToast()
  return useMutation({
    mutationFn: ({ sessionId, targetAreaId }: { sessionId: number; targetAreaId: number }) =>
      post(`/coverage/run?session_id=${sessionId}&target_area_id=${targetAreaId}`),
    onSuccess: (_, { sessionId }) => {
      void qc.invalidateQueries({ queryKey: ['coverage', sessionId] })
      addToast('Coverage analysis complete', 'success')
    },
    onError: (e: Error) => addToast(e.message, 'error'),
  })
}

export function useApplyFlightSync() {
  const qc = useQueryClient()
  const { addToast } = useToast()
  return useMutation({
    mutationFn: ({ sessionId, offsetS, toleranceS }: { sessionId: number; offsetS: number; toleranceS: number }) =>
      post<FlightSyncResult>(`/flight-logs/apply?session_id=${sessionId}&offset_s=${offsetS}&tolerance_s=${toleranceS}`),
    onSuccess: ({ applied, newly_usable }, { sessionId }) => {
      refreshPhotos(qc, sessionId)
      addToast(`${applied} photo${applied === 1 ? '' : 's'} placed, ${newly_usable} now usable`, 'success')
    },
    onError: (e: Error) => addToast(e.message, 'error'),
  })
}

export function useFlagImage() {
  const qc = useQueryClient()
  const { addToast } = useToast()
  return useMutation({
    mutationFn: ({ id, flag }: { id: number; flag: string }) =>
      patch<Image>(`/images/${id}`, { flag }),
    onSuccess: (updated) => {
      void qc.invalidateQueries({ queryKey: ['images', updated.session_id] })
    },
    onError: (e: Error) => addToast(e.message, 'error'),
  })
}

export function useGeneratePlan() {
  const qc = useQueryClient()
  const { addToast } = useToast()
  return useMutation({
    mutationFn: (body: { target_area_id: number; altitude_ft: number; side_overlap_pct: number; forward_overlap_pct: number }) =>
      post<{ id: number; lanes_geojson: string }>('/plans/generate', body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['plans'] })
      addToast('Mission plan generated', 'success')
    },
    onError: (e: Error) => addToast(e.message, 'error'),
  })
}

/** List a new import before the next refetch, so the picker keeps it selected. */
export function addImportedSession(queryClient: QueryClient, session: Session) {
  const listed: ListedSession = { ...session, state: 'no_photos', picture: null, taken_at: null }
  for (const projectId of new Set([session.project_id ?? null, null])) {
    queryClient.setQueryData<ListedSession[]>(['sessions', projectId], (old) =>
      old && [listed, ...old.filter((s) => s.id !== session.id)])
  }
  void queryClient.invalidateQueries({ queryKey: ['sessions'] })
}

export function useImportSession() {
  const queryClient = useQueryClient()
  const { addToast } = useToast()
  const [importingSessionId, setImportingSessionId] = useState<number | null>(null)

  const progressQuery = useQuery({
    queryKey: ['session-progress', importingSessionId],
    queryFn: () => get<{
      processed: number
      total: number
      status: 'running' | 'done' | 'error' | 'unknown'
      error?: string
    }>(
      `/sessions/${importingSessionId}/progress`
    ),
    enabled: importingSessionId !== null,
    refetchInterval: (query) => importProgressRefetchInterval(query.state.data?.status),
  })

  useEffect(() => {
    const status = progressQuery.data?.status
    if (!status || importingSessionId === null) return
    if (status === 'done') {
      refreshPhotos(queryClient, importingSessionId)
      addToast('Session imported successfully', 'success')
      // #860: retain the tracked session id so the modal's post-import
      // Quick QA card can still observe the terminal progress. isImporting
      // flips false for terminal states below; reset() clears it entirely
      // when the modal closes or a new import starts.
    } else if (status === 'error') {
      addToast(progressQuery.data?.error || 'Import failed', 'error')
    }
    // 'unknown' (#507) has no effect branch: the id stays tracked so the
    // modal can surface the progress-unavailable panel until reset().
  }, [progressQuery.data?.status, progressQuery.data?.error, importingSessionId, queryClient, addToast])

  const mutation = useMutation({
    mutationFn: (body: { folder_path: string; name: string; project_id: number | null }) =>
      post<Session>('/sessions/import', body),
    onSuccess: (session) => {
      addImportedSession(queryClient, session)
      setImportingSessionId(session.id)
    },
    onError: () => addToast('Failed to start import', 'error'),
  })

  return {
    ...mutation,
    // Clear the tracked session id so reopening the modal starts fresh.
    reset: () => {
      mutation.reset()
      setImportingSessionId(null)
    },
    progress: progressQuery.data ?? null,
    // A terminal status is no longer an active import: the modal must be
    // closable and the QA card visible, while the retained `progress`
    // payload keeps the final state readable (#860).
    isImporting:
      importingSessionId !== null
      && progressQuery.data?.status !== 'done'
      && progressQuery.data?.status !== 'error',
  }
}
