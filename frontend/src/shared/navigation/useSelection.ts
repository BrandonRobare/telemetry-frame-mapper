/* Which project and session are selected, whether or not a picker is on screen. */
import { useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useProjects } from '../../features/sessions/useProjects'
import { useSessions } from '../../features/sessions/useSessions'
import type { Session } from '../../types/api'
import { ApiError, get } from '../api/client'
import { getUrlParam, setUrlParam } from '../hooks/useUrlState'
import { type ProjectScope, useMapStore } from '../stores/mapStore'

const STORAGE_KEY = 'fm-selection'

function parseId(value: unknown): number | null {
  const text = String(value)
  return /^[1-9]\d*$/.test(text) ? Number(text) : null
}

function parseProject(value: unknown): ProjectScope {
  return value === 'all' || value === 'none' ? value : parseId(value)
}

function savedSelection(): { project: ProjectScope; session: number | null } {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Record<string, unknown> | null
    return { project: parseProject(saved?.project), session: parseId(saved?.session) }
  } catch {
    return { project: null, session: null }
  }
}

/** Puts the remembered ids in the store: the address's, else the last ones used here. */
export function restoreSelection(): void {
  let project = parseProject(getUrlParam('project'))
  let session = parseId(getUrlParam('session'))
  // Never mix the two: a stored session would overrule the project a link names.
  if (project === null && session === null) ({ project, session } = savedSelection())
  if (project !== null || session !== null) {
    useMapStore.setState({ selectedProjectId: project, selectedSessionId: session })
  }
}

const isGone = (error: unknown) => error instanceof ApiError && error.status === 404

/** Default to the newest project and session. */
export function useSelection() {
  const projectId = useMapStore((s) => s.selectedProjectId)
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const setProject = useMapStore((s) => s.setProject)
  const setSession = useMapStore((s) => s.setSession)
  const { data: projects, isLoadingError: projectsFailed } = useProjects()
  const { data: sessions, error: listError, isLoadingError: sessionsFailed } = useSessions(projectId)
  const listed = sessions?.find((s) => s.id === sessionId)
  // Only asked about a session the list does not hold: deleted, or in another project.
  const lookup = useQuery<Session>({
    queryKey: ['session-owner', sessionId],
    queryFn: () => get<Session>(`/sessions/${sessionId}`),
    enabled: sessionId !== null && !listed && (sessions !== undefined || listError !== null),
    retry: (count, error) => !isGone(error) && count < 2,
  })
  const owner = listed ?? (lookup.isFetching ? undefined : lookup.data)

  useEffect(() => {
    if (sessionId !== null) {
      if (!listed && isGone(lookup.error)) setSession(null)
      // An explicit All projects view can hold any session.
      else if (projectId !== 'all' && owner?.project_id !== undefined) {
        const scope = owner.project_id ?? 'none'
        if (scope !== projectId) setProject(scope)
      }
      return
    }
    if (!projects) return
    const newest = projects[0]?.id ?? null
    if (projectId === null ? newest !== null : typeof projectId === 'number' && isGone(listError)) setProject(newest)
    else if (sessions?.[0]) setSession(sessions[0].id)
  }, [projects, sessions, listError, lookup.error, listed, owner, projectId, sessionId, setProject, setSession])

  useEffect(() => {
    setUrlParam('project', projectId === null ? null : String(projectId))
    setUrlParam('session', sessionId === null ? null : String(sessionId))
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ project: projectId, session: sessionId }))
    } catch {
      // Storage can be unavailable; the address still carries the selection.
    }
  }, [projectId, sessionId])

  return {
    loading: projects === undefined || sessions === undefined || !!sessions?.length,
    failed: projectsFailed || sessionsFailed,
    /** Nothing was ever imported here, and no project was made. */
    empty: sessionId === null && projects?.length === 0 && sessions?.length === 0,
  }
}
