import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { post, patch } from './client'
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
