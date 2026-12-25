import { formatTime } from './time'
import { ROLES, type TeslaTiming } from './useTeslaCapture'

type Window = NonNullable<TeslaTiming['window']>

const SOLVERS: Record<string, string> = { dashsplat: 'Dashsplat', visual_rig: 'Visual rig' }
const ROLE_NAMES: Record<string, string> = Object.fromEntries(ROLES)

function Reasons({ reasons }: { reasons: Window['reasons'] }) {
  if (reasons.length === 0) return null
  return (
    <ul style={{ margin: '2px 0 0', paddingLeft: 18 }}>
      {reasons.map((reason) => <li key={reason.message}>{reason.message}</li>)}
    </ul>
  )
}

function holeText({ role, holes }: Window['holes'][number]) {
  const name = ROLE_NAMES[role] ?? role
  if (holes === null) return `${name}: gaps not known, not lined up.`
  const spans = holes.map(([from, to]) => `${formatTime(from)} (${((to - from) / 1e6).toFixed(2)} s)`)
  return `${name}: ${spans.length > 1 ? 'gaps' : 'gap'} at ${spans.join(', ')}.`
}

/** What was answered when a window was saved. */
export default function WindowAnswer({ window }: { window: Window }) {
  const holes = window.holes.filter((h) => h.holes === null || h.holes.length > 0)
  return (
    <div style={{ marginTop: 8 }}>
      <p style={{ margin: 0, fontWeight: 600 }}>
        {`Saved window: ${formatTime(window.start_us)} to ${formatTime(window.end_us)}`}
      </p>
      <p style={{ margin: '2px 0', color: window.status === 'ready' ? 'var(--success)' : 'var(--warning)' }}>
        {window.status === 'ready' ? 'Ready' : 'Blocked'}
      </p>
      <Reasons reasons={window.reasons} />
      {!window.measurement_current && (
        <p style={{ color: 'var(--warning)' }}>
          The drive was measured again since this window was saved. Save it again.
        </p>
      )}
      <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
        {window.eligibility.map((solver) => (
          <li key={solver.solver}>
            {`${SOLVERS[solver.solver] ?? solver.solver}: ${solver.eligible ? 'qualifies' : 'does not qualify'}`}
            <Reasons reasons={solver.reasons} />
          </li>
        ))}
      </ul>
      {holes.map((h) => <p key={h.role} style={{ margin: '4px 0 0' }}>{holeText(h)}</p>)}
    </div>
  )
}
