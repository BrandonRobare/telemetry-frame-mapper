import type { Session } from '../../types/api'
import type { CaptureSource } from './stages'

/** Where a session's footage came from. The API has no source field yet (#1052), so this
    is the one place to change when it does. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- the argument is what a source field will be read from
export function sessionSource(_session: Session | null | undefined): CaptureSource {
  return 'drone'
}
