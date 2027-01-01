import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'

/** The photos ticked "For reconstruction". Once there is one, a run takes only ticked photos. */
export function useFrameSelection(sessionId: number) {
  return useQuery<{ image_ids: number[] }>({
    queryKey: ['frame-selection', sessionId],
    queryFn: () => get(`/reconstruction/frame-selection/${sessionId}`),
  })
}
