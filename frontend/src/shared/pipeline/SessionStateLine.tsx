import { describeState, type SessionStatus } from './stages'

/** A session's state and what to do next, worded the same on every screen. */
export function SessionStateLine({ status }: { status: Pick<SessionStatus, 'stageList' | 'stage' | 'state' | 'nextAction'> }) {
  return (
    <span data-testid="session-state">
      <span style={{ color: status.state === 'failed' ? 'var(--danger)' : 'var(--accent-strong)', fontWeight: 600 }}>
        {describeState(status)}
      </span>
      {` · Next: ${status.nextAction.label}`}
    </span>
  )
}
