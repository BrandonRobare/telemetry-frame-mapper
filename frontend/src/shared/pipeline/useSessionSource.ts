import { useSession } from '../../features/map/hooks/useSession'
import { useSessions } from '../../features/sessions/useSessions'
import { useMapStore } from '../stores/mapStore'
import { sessionSource } from './source'
import type { CaptureSource } from './stages'

/** A session's source; undefined until it is known, so that nothing is asked too early.
    The session list usually knows before the session itself has loaded. */
export function useSourceOf(sessionId: number | null): CaptureSource | undefined {
  const { data, isError } = useSession(sessionId)
  const projectId = useMapStore((s) => s.selectedProjectId)
  const { data: listed } = useSessions(projectId, { enabled: sessionId !== null })
  if (sessionId === null) return 'drone'
  if (data !== undefined) return sessionSource(data)
  const known = Array.isArray(listed) ? listed.find((s) => s.id === sessionId) : undefined
  return known || isError ? sessionSource(known) : undefined
}

/** The selected session's source, for screens that do not need its whole status. */
export function useSessionSource() {
  return useSourceOf(useMapStore((s) => s.selectedSessionId))
}
