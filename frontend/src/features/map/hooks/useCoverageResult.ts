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

/** The covered share in whole percent. 99.8% is not all of it. */
export const coveredPercent = ({ coverage_pct, gap_geojson }: CoverageResult) =>
  Math.min(Math.round(coverage_pct ?? 0), gap_geojson ? 99 : 100)
