import { useSession } from '../../features/map/hooks/useSession'
import { useMapStore } from '../stores/mapStore'
import { sessionSource } from './source'

/** The selected session's source, for screens that do not need its whole status. */
export function useSessionSource() {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  return sessionSource(useSession(sessionId).data)
}
