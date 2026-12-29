import { useQuery } from '@tanstack/react-query'
import type { QuickReport } from '../../../types/api'
import { get } from '../../../shared/api/client'
import { useSourceOf } from '../../../shared/pipeline/useSessionSource'

export function useQuickReport(id: number | null) {
  const drone = useSourceOf(id) === 'drone'
  return useQuery<QuickReport>({
    queryKey: ['session', id, 'quick-report'],
    queryFn: () => get<QuickReport>(`/sessions/${id}/quick-report`),
    enabled: id !== null && drone,
    staleTime: 30_000,
  })
}