import { useInfiniteQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import type { components } from '../../types/api.generated'

export type TeslaCapture = components['schemas']['TeslaCaptureOut']

export const PAGE_SIZE = 50
export const teslaCaptureKey = (sessionId: number | null) => ['tesla-capture', sessionId]

export const isInspecting = (state: TeslaCapture['inspection_state'] | undefined) =>
  state === 'pending' || state === 'running'

/** A Tesla session's inspection and its minutes, polled while it runs. null asks nothing. */
export function useTeslaCapture(sessionId: number | null) {
  return useInfiniteQuery({
    queryKey: teslaCaptureKey(sessionId),
    queryFn: ({ pageParam }) =>
      get<TeslaCapture>(`/sessions/${sessionId}/tesla/capture?offset=${pageParam}&limit=${PAGE_SIZE}`),
    initialPageParam: 0,
    getNextPageParam: (last: TeslaCapture) => {
      const next = last.offset + (last.groups?.length ?? 0)
      return next < last.total_groups ? next : undefined
    },
    enabled: sessionId !== null,
    refetchInterval: (query) => (isInspecting(query.state.data?.pages[0]?.inspection_state) ? 2000 : false),
  })
}
