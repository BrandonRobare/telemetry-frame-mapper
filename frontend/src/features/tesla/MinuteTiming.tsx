import { formatTime } from './time'
import { ROLES, type TeslaTiming } from './useTeslaCapture'
import { StatusBadge } from '../../shared/components/Badge'

type Minute = TeslaTiming['minutes'][number]
type Camera = Minute['cameras'][number]

const METHODS: Record<string, string> = {
  sequence: 'frame counter',
  clip_end: 'clip end',
  telemetry: 'telemetry values',
  motion: 'picture motion',
}
const GAP_US = 1_000_000 // files lose up to about half a second; a solver bridges up to one
const muted = { color: 'var(--text-muted)' }
const seconds = (us: number) => `${(Math.abs(us) / 1e6).toFixed(2)} s`

const rolesOf = (minutes: Minute[]) =>
  ROLES.filter(([role]) => minutes.some((m) => m.cameras.some((c) => c.role === role)))

/** "minute 2" or "minutes 2 to 5, 9". */
function numbered(indexes: number[]): string {
  const runs: [number, number][] = []
  for (const index of indexes) {
    const last = runs.at(-1)
    if (last && last[1] === index) last[1] = index + 1
    else runs.push([index + 1, index + 1])
  }
  const text = runs.map(([a, b]) => (a === b ? `${a}` : `${a} to ${b}`)).join(', ')
  return `${indexes.length > 1 ? 'minutes' : 'minute'} ${text}`
}

/** The drive from start to end: minutes, what is not lined up and gaps, then the same in words. */
export function Strip({ minutes, duration, from, to }: { minutes: Minute[]; duration: number; from: number | null; to: number | null }) {
  const roles = rolesOf(minutes)
  const unaligned = minutes.filter((m) => m.cameras.some((c) => c.offset_us === null))
  const missing = minutes.filter((m) => m.cameras.length < roles.length)
  const gaps = minutes.flatMap((m, i) => {
    const before = i ? minutes[i - 1]!.end_us : 0
    return m.start_us - before > GAP_US ? [[before, m.start_us] as const] : []
  })
  const place = (start: number, end: number) =>
    ({ position: 'absolute', top: 0, bottom: 0, left: `${(start / duration) * 100}%`, width: `${((end - start) / duration) * 100}%` }) as const
  return (
    <>
      <div aria-hidden="true" style={{ position: 'relative', height: 20, border: '1px solid var(--border-strong)', background: 'var(--surface)', overflow: 'hidden' }}>
        {minutes.map((m) => (
          <div
            key={m.index}
            style={{
              ...place(m.start_us, m.end_us),
              borderLeft: '1px solid var(--border-strong)',
              background: unaligned.includes(m)
                ? 'repeating-linear-gradient(45deg, var(--warning-accent) 0 3px, transparent 3px 7px)'
                : 'var(--surface-2)',
            }}
          />
        ))}
        {gaps.map(([a, b]) => <div key={a} style={{ ...place(a, b), background: 'var(--danger-accent)' }} />)}
        {from !== null && to !== null && to > from && (
          <div style={{ ...place(from, to), border: '3px solid var(--mark)', outline: '1px solid var(--mark-line)' }} />
        )}
      </div>
      <p data-testid="strip-text" className="text-xs" style={{ ...muted, margin: '4px 0 0' }}>
        {[
          `${minutes.length} ${minutes.length === 1 ? 'minute' : 'minutes'}, ${formatTime(duration)} long.`,
          unaligned.length ? `Not lined up: ${numbered(unaligned.map((m) => m.index))}.` : 'Every minute is lined up.',
          gaps.length ? `Nothing recorded: ${gaps.map(([a, b]) => `${formatTime(a)} to ${formatTime(b)}`).join(', ')}.` : '',
          missing.length ? `A camera has no file: ${numbered(missing.map((m) => m.index))}.` : '',
        ].filter(Boolean).join(' ')}
      </p>
    </>
  )
}

function CameraCell({ camera }: { camera: Camera | undefined }) {
  if (!camera) return <StatusBadge kind="plain" label="No file" />
  const lined = camera.offset_us !== null
  const lost = camera.dropped_frames ?? 0
  return (
    <details>
      <summary className="cursor-pointer" style={{ minHeight: 24, whiteSpace: 'nowrap' }}>
        <StatusBadge
          kind={lost ? 'caution' : lined ? 'done' : 'plain'}
          label={`${lined ? 'Lined up' : 'Not lined up'}${lost ? ', lost frames' : ''}`}
        />
      </summary>
      <div className="text-xs" style={{ ...muted, minWidth: 180 }}>
        <div>
          {camera.role === 'front'
            ? 'The others are measured against this camera.'
            : camera.offset_us !== null
              ? `Starts ${seconds(camera.offset_us)} ${camera.offset_us < 0 ? 'before' : 'after'} the front camera.`
              : camera.reason_message}
        </div>
        {lost > 0 && <div>{`${lost} ${lost === 1 ? 'frame' : 'frames'} lost.`}</div>}
        <div>
          {`Telemetry: ${camera.telemetry.usable ? 'present' : 'none'}. Position: ${camera.position_present ? 'present' : 'none'}.`}
        </div>
        {camera.estimates.length > 0 && (
          <details>
            <summary className="cursor-pointer" style={{ minHeight: 24 }}>Details</summary>
            <ul style={{ margin: 0, paddingLeft: 16 }}>
              {camera.estimates.map((e) => (
                <li key={e.method}>
                  {`${METHODS[e.method] ?? e.method}: `}
                  {e.offset_us === null ? '' : `${e.offset_us < 0 ? '−' : '+'}${seconds(e.offset_us)}, `}
                  {e.spread_us === null ? '' : `± ${seconds(e.spread_us)}, `}
                  {e.used ? 'used' : e.reason}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </details>
  )
}

export function MinuteTable({ minutes }: { minutes: Minute[] }) {
  const roles = rolesOf(minutes)
  const stuck = { position: 'sticky', background: 'var(--surface)' } as const
  return (
    <div
      role="region"
      aria-label="Scrollable timing table"
      tabIndex={0}
      style={{ overflow: 'auto', maxHeight: '50vh', border: '1px solid var(--border)', background: 'var(--surface)' }}
    >
      <table aria-label="Timing by minute" className="fm-table">
        <thead>
          <tr>
            <th scope="col" style={{ ...stuck, top: 0, left: 0, zIndex: 2 }}>Minute</th>
            {roles.map(([role, label]) => <th key={role} scope="col" style={{ ...stuck, top: 0, zIndex: 1 }}>{label}</th>)}
          </tr>
        </thead>
        <tbody>
          {minutes.map((minute) => (
            <tr key={minute.index}>
              <th scope="row" style={{ ...stuck, left: 0, color: 'var(--text)', verticalAlign: 'top' }}>
                {minute.index + 1}
                <div style={muted}>{formatTime(minute.start_us)}</div>
                {minute.placement === 'filename' && <div style={muted}>to about 1 s</div>}
              </th>
              {roles.map(([role]) => (
                <td key={role} style={{ verticalAlign: 'top' }}>
                  <CameraCell camera={minute.cameras.find((c) => c.role === role)} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
