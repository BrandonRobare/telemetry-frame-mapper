import type { Session } from '../../types/api'
import type { CaptureSource } from './stages'

/** Where a session's footage came from. */
export function sessionSource(session: Session | null | undefined): CaptureSource {
  return session?.source ?? 'drone'
}
