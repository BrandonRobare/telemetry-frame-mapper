import { useQuery } from '@tanstack/react-query'
import type { Session } from '../../types/api'
import { ApiError, get } from '../../shared/api/client'

export function useSessions(projectId: number | null, refetchOnMount?: 'always', enabled = true) {
  const endpoint = projectId !== null ? `/projects/${projectId}/sessions` : '/sessions'
  return useQuery<Session[]>({
    queryKey: ['sessions', projectId],
    queryFn: () => get<Session[]>(endpoint),
    staleTime: 30_000,
    refetchOnMount,
    enabled,
    // A deleted project stays deleted.
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 3,
  })
}
