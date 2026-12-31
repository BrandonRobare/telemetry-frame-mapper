import { useQuery } from '@tanstack/react-query'
import type { ListedSession } from '../../types/api'
import { ApiError, get } from '../../shared/api/client'
import { projectIdForApi, type ProjectScope } from '../../shared/stores/mapStore'

export const inScope = (session: Pick<ListedSession, 'project_id'>, scope: ProjectScope) =>
  typeof scope === 'number' ? session.project_id === scope : scope !== 'none' || session.project_id == null

const unassigned = (sessions: ListedSession[]) => sessions.filter((s) => inScope(s, 'none'))

interface Options {
  enabled?: boolean
  /** For a screen that shows counts, states and pictures: ask again when it opens, and while a run or an import goes on. */
  live?: boolean
}

export function useSessions(scope: ProjectScope, { enabled = true, live = false }: Options = {}) {
  const projectId = projectIdForApi(scope)
  const endpoint = projectId !== null ? `/projects/${projectId}/sessions` : '/sessions'
  return useQuery<ListedSession[]>({
    queryKey: ['sessions', projectId],
    queryFn: () => get<ListedSession[]>(endpoint),
    select: scope === 'none' ? unassigned : undefined,
    staleTime: 30_000,
    refetchOnMount: live ? 'always' : true,
    refetchInterval: (query) => (live && query.state.data?.some((s) => s.state === 'running' || s.state === 'importing') ? 5000 : false),
    enabled,
    // A deleted project stays deleted.
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 3,
  })
}
