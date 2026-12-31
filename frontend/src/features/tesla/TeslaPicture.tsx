import { useEffect, useRef, useState } from 'react'
import { useOver } from '../../shared/components/useOver'
import { capital } from '../../shared/utils/capital'
import { loadPicture, useRevoke, type Answer } from './drivePicture'
import { formatTime } from './time'

const REST_MS = 150 // the playhead has to stand this long before a picture is asked for
const PLAYING_MS = 500 // and while it plays, at most one is asked this often
type Shown = Answer & { role: string; time: number }

const name = (role: string) => capital(role.replace('_', ' '))

/** One camera's picture at the playhead. It owns no time: it shows what `time` asks for. */
export default function TeslaPicture({ path, cameras, time, end, running, visible, picked, onPick }: {
  path: string // of the drive
  cameras: string[]
  time: number
  end: number // the window does not hold its end
  running: boolean
  visible: boolean
  picked: string | null
  onPick: (camera: string) => void
}) {
  const { narrow } = useOver()
  const role = cameras.find((camera) => camera === picked) ?? cameras[0]!
  const [shown, setShown] = useState<Shown | null>(null)
  const latest = useRef(time)
  useEffect(() => {
    latest.current = time
  }, [time])

  useEffect(() => {
    if (!visible || running) return
    const stop = new AbortController()
    const timer = setTimeout(() => void ask(path, role, time, end, stop.signal, setShown), REST_MS)
    return () => {
      clearTimeout(timer)
      stop.abort()
    }
  }, [path, role, time, end, running, visible])

  useEffect(() => {
    if (!visible || !running) return
    const stop = new AbortController()
    let waiting = false
    const next = async () => {
      if (waiting) return
      waiting = true
      await ask(path, role, latest.current, end, stop.signal, setShown)
      waiting = false
    }
    void next()
    const timer = setInterval(() => void next(), PLAYING_MS)
    return () => {
      clearInterval(timer)
      stop.abort()
    }
  }, [path, role, end, running, visible])

  useRevoke(shown)

  const current = shown?.role === role ? shown : null
  const what = current && `${name(role)} camera at ${formatTime(current.time)}`
  return (
    <>
      <header>
        <label>
          {!narrow && 'Camera'}
          <select aria-label="Camera" value={role} onChange={(e) => onPick(e.target.value)}>
            {cameras.map((camera) => <option key={camera} value={camera}>{name(camera)}</option>)}
          </select>
        </label>
      </header>
      {current && 'url' in current
        ? <img className="fm-picture" src={current.url} alt={what!} />
        : <div className="fm-picture" />}
      {/* Its own time: a picture stays until the next one is there. */}
      {!current ? <p role="status">Reading the picture…</p>
        : <p>{'url' in current ? what : `${what}: ${current.message}`}</p>}
    </>
  )
}

async function ask(
  path: string,
  role: string,
  time: number,
  end: number,
  signal: AbortSignal,
  show: (shown: Shown) => void,
) {
  const t = Math.round(Math.min(time, end - 1))
  const answer = await loadPicture(`${path}/picture?role=${role}&t_us=${t}`, signal)
  if (answer) show({ ...answer, role, time })
}
