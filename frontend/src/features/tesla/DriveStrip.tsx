import type { KeyboardEvent } from 'react'
import { useDrivePicture } from './drivePicture'
import { formatTime } from './time'

const PICTURES = 8
const REST_MS = 300 // the cameras above ask first

function Still({ path, role, time }: { path: string | null; role: string; time: number }) {
  const shown = useDrivePicture(path, role, time, REST_MS)
  return shown && 'url' in shown
    ? <img className="fm-picture" src={shown.url} alt="" />
    : <div className="fm-picture" title={shown?.message} />
}

/** A native slider over the whole strip. The arrow keys move it by a second, with Shift by a tenth. */
function Slider({ name, kind, duration, value, onChange }: {
  name: string
  kind: 'moment' | 'start' | 'end'
  duration: number
  value: number
  onChange: (us: number) => void
}) {
  const last = Math.floor(duration / 100_000) // in tenths, as the times are written
  const tenths = Math.round(value / 100_000)
  function onKeyDown(e: KeyboardEvent) {
    const way = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key]
    if (!way || e.metaKey || e.ctrlKey || e.altKey) return
    e.preventDefault()
    onChange(Math.min(last, Math.max(0, tenths + way * (e.shiftKey ? 1 : 10))) * 100_000)
  }
  return (
    <input
      type="range"
      className="fm-strip-slider"
      data-kind={kind}
      aria-label={name}
      aria-valuetext={formatTime(value)}
      min={0}
      max={last}
      value={tenths}
      onChange={(e) => onChange(Number(e.target.value) * 100_000)}
      onKeyDown={onKeyDown}
    />
  )
}

const MARKS = [1, 5, 10, 30, 60, 120] // minutes between the times below the strip

interface Props {
  path: string | null // of the drive, unless its files are away
  role: string // whose pictures it shows
  duration: number
  /** Without the functions the strip is only a picture. */
  time?: number
  onTime?: (us: number) => void
  /** The part to use, once one can be chosen. A side that cannot be read is null. */
  part?: { start: number | null; end: number | null; onStart?: (us: number) => void; onEnd?: (us: number) => void }
}

/** The whole drive as a strip of pictures: the chosen part in yellow, the rest darkened. */
export default function DriveStrip({ path, role, duration, time = 0, onTime, part }: Props) {
  const at = (us: number) => `${(Math.min(us, duration) / duration) * 100}%`
  const { start = null, end = null } = part ?? {}
  const chosen = start !== null && end !== null && end > start && start < duration
  const every = MARKS.map((minutes) => minutes * 60e6).find((us) => duration / us <= 8) ?? duration
  const marks = Array.from({ length: Math.ceil(duration / every) }, (_, i) => i * every)
    .filter((us) => us < duration * 0.92)
  return (
    <div className="fm-strip-frame">
      <div className="fm-drive-strip">
        <div className="fm-strip-pictures" aria-hidden="true">
          {Array.from({ length: PICTURES }, (_, i) => (
            <Still key={i} path={path} role={role} time={Math.floor(((i + 0.5) / PICTURES) * duration)} />
          ))}
        </div>
        {chosen && (
          <>
            <div className="fm-strip-rest" style={{ left: 0, width: at(start) }} />
            <div className="fm-strip-rest" style={{ left: at(end), right: 0 }} />
            <div className="fm-strip-part" style={{ left: at(start), width: at(Math.min(end, duration) - start) }} />
          </>
        )}
        {onTime && <Slider kind="moment" name="Moment shown" duration={duration} value={time} onChange={onTime} />}
        {part?.onStart && <Slider kind="start" name="Start" duration={duration} value={start ?? 0} onChange={part.onStart} />}
        {part?.onEnd && <Slider kind="end" name="End" duration={duration} value={end ?? duration} onChange={part.onEnd} />}
      </div>
      <div className="fm-strip-times" aria-hidden="true">
        {marks.map((us) => <span key={us} style={{ left: at(us) }}>{formatTime(us).slice(0, -2)}</span>)}
        <span style={{ right: 0 }}>{formatTime(duration).slice(0, -2)}</span>
      </div>
    </div>
  )
}
