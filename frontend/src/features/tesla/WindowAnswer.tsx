import { Caution, StatusBadge } from '../../shared/components/Badge'
import { Fold } from '../../shared/components/Fold'
import { countOf } from '../../shared/utils/count'
import { formatTime } from './time'
import { ROLES, type TeslaTiming } from './useTeslaCapture'

type Window = NonNullable<TeslaTiming['window']>

const ROLE_NAMES: Record<string, string> = Object.fromEntries(ROLES)

function holeText({ role, holes }: Window['holes'][number]) {
  const name = ROLE_NAMES[role] ?? role
  if (holes === null) return `${name}: gaps not known, not lined up.`
  const spans = holes.map(([from, to]) => `${formatTime(from)} (${((to - from) / 1e6).toFixed(2)} s)`)
  return `${name}: ${spans.length > 1 ? 'gaps' : 'gap'} at ${spans.join(', ')}.`
}

/** What the saved window is good for. Whether this computer can build a scene is another question. */
export default function WindowAnswer({ window, blocker }: { window: Window; blocker: string | null }) {
  const reasons = window.reasons.map((r) => r.message).filter((message) => !blocker?.includes(message))
  const holes = window.holes.filter((h) => h.holes === null || h.holes.length > 0)
  return (
    <div className="fm-window-answer">
      {blocker === null
        ? <StatusBadge kind="done" label="Ready for a 3D scene" />
        : <Caution>{blocker}{window.status === 'ready' && window.measurement_current && ' Route can still show this part.'}</Caution>}
      {reasons.map((message) => <p key={message}>{message}</p>)}
      {holes.length > 0 && (
        <Fold title={`Gaps in ${countOf(holes.length, 'camera')}`}>
          {holes.map((h) => <p key={h.role} className="fm-muted">{holeText(h)}</p>)}
        </Fold>
      )}
    </div>
  )
}
