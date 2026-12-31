import { formatTime } from './time'
import { rolesOf } from './timingWords'
import type { TeslaTiming } from './useTeslaCapture'
import { StatusBadge } from '../../shared/components/Badge'

type Minute = TeslaTiming['minutes'][number]
type Camera = Minute['cameras'][number]

const METHODS: Record<string, string> = {
  sequence: 'frame counter',
  clip_end: 'clip end',
  telemetry: 'telemetry values',
  motion: 'picture motion',
}
const muted = { color: 'var(--text-muted)' }
const seconds = (us: number) => `${(Math.abs(us) / 1e6).toFixed(2)} s`

function CameraCell({ camera }: { camera: Camera | undefined }) {
  if (!camera) return <StatusBadge kind="plain" label="No file" />
  const lined = camera.offset_us !== null
  const lost = camera.dropped_frames ?? 0
  return (
    <details>
      <summary style={{ whiteSpace: 'nowrap' }}>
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
            <summary>Details</summary>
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
      className="fm-panel"
      role="region"
      aria-label="Scrollable timing table"
      tabIndex={0}
      style={{ overflow: 'auto', maxHeight: '50vh' }}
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
