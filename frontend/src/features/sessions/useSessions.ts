import { useQuery } from '@tanstack/react-query'
import type { ListedSession } from '../../types/api'
import { ApiError, get } from '../../shared/api/client'
import { projectIdForApi, type ProjectScope } from '../../shared/stores/mapStore'

const unassigned = (sessions: ListedSession[]) => sessions.filter((s) => s.project_id == null)

export function useSessions(scope: ProjectScope, refetchOnMount?: 'always', enabled = true) {
  const projectId = projectIdForApi(scope)
  const endpoint = projectId !== null ? `/projects/${projectId}/sessions` : '/sessions'
  return useQuery<ListedSession[]>({
    queryKey: ['sessions', projectId],
    queryFn: () => get<ListedSession[]>(endpoint),
    select: scope === 'none' ? unassigned : undefined,
    staleTime: 30_000,
    refetchOnMount,
    enabled,
    // A deleted project stays deleted.
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 3,
  })
}
