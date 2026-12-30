import type { ReactNode } from 'react'
import { Icon } from '../../shared/components/Icon'
import { useDrivePicture } from './drivePicture'
import { formatTime } from './time'
import { ROLES, type TeslaTiming } from './useTeslaCapture'

const REST_MS = 150 // so that dragging does not ask for every picture on the way

// As they look around the car: the front large, then left to right.
const AROUND = ['front', 'left_pillar', 'back', 'right_pillar', 'left_repeater', 'right_repeater']
const NAMES: Record<string, string> = Object.fromEntries(ROLES)

function Camera({ path, role, time, state }: { path: string | null; role: string; time: number; state: string | null }) {
  const shown = useDrivePicture(path, role, time, REST_MS)
  const name = NAMES[role] ?? role
  return (
    <figure className="fm-camera" aria-busy={path !== null && shown?.time !== time}>
      {shown && 'url' in shown
        ? <img className="fm-picture" src={shown.url} alt={`${name} camera at ${formatTime(shown.time)}`} />
        : <div className="fm-picture"><span>{shown?.message}</span></div>}
      <figcaption>
        <strong>{name}</strong>
        {state && (
          <span className="fm-muted">
            {state === 'Lined up' && <Icon name="check" size={16} />}
            {state}
          </span>
        )}
      </figcaption>
    </figure>
  )
}

/** How a camera is lined up in the minute that holds the time. Nothing is said before measuring. */
function stateAt({ measurement, minutes }: TeslaTiming, role: string, time: number): string | null {
  const minute = minutes.findLast((m) => m.start_us <= time)
  if (measurement === null || !minute) return null
  const camera = minute.cameras.find((c) => c.role === role)
  if (!camera) return 'No file'
  return camera.offset_us === null ? 'Not lined up' : 'Lined up'
}

/** Every camera of a drive at one moment, with words beside the small ones. */
export default function Cameras({ path, timing, time, children }: {
  path: string | null // of the drive, unless its files are away
  timing: TeslaTiming
  time: number
  children: ReactNode
}) {
  const [large, ...others] = AROUND.filter((role) => timing.cameras.includes(role))
  const camera = (role: string) => (
    <Camera key={role} path={path} role={role} time={time} state={stateAt(timing, role, time)} />
  )
  return (
    <div className="fm-cameras">
      {large && camera(large)}
      <div>
        {others.map(camera)}
        <div className="fm-cameras-words">{children}</div>
      </div>
    </div>
  )
}
