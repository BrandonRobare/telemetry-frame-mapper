import { useQuery } from '@tanstack/react-query'
import type { CoverageResult } from '../../../types/api'
import { get } from '../../../shared/api/client'
import { useSourceOf } from '../../../shared/pipeline/useSessionSource'

export function useCoverageResult(sessionId: number | null) {
  const drone = useSourceOf(sessionId) === 'drone'
  return useQuery<CoverageResult | null>({
    queryKey: ['coverage', sessionId],
    queryFn: () => get<CoverageResult | null>(`/coverage/results?session_id=${sessionId}`),
    enabled: sessionId !== null && drone,
    staleTime: 30_000,
  })
}
