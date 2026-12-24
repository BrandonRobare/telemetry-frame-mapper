import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import type { Image } from '../../types/api'

export function useImages(sessionId: number | null) {
  return useQuery<Image[]>({
    queryKey: ['images', sessionId],
    queryFn: () => get<Image[]>(`/images?session_id=${sessionId}`),
    enabled: sessionId !== null,
  })
}
