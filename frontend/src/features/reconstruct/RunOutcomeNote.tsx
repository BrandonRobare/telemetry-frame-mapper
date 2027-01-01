import { useSystemResources } from '../splat/queries'
import { runOutcome } from './runOutcome'

/** What Start will give, in words. The button points here with aria-describedby. */
export function RunOutcomeNote({ id }: { id: string }) {
  const { data: tools } = useSystemResources()
  const outcome = runOutcome(tools)
  if (!outcome) return null
  return (
    <div id={id} className="text-sm">
      <span style={outcome.blocked ? { color: 'var(--danger)' } : undefined}>{outcome.text}</span>
      {outcome.install && (
        <> Install it with:<code style={{ display: 'block', whiteSpace: 'pre-wrap' }}>{outcome.install}</code></>
      )}
    </div>
  )
}
