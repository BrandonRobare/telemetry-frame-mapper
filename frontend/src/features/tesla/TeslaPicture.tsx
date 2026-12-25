import { useEffect, useRef, useState } from 'react'
import { apiUrl } from '../../shared/api/client'
import { formatTime } from './time'

const REST_MS = 150 // the playhead has to stand this long before a picture is asked for
const PLAYING_MS = 500 // and while it plays, at most one is asked this often
const FAILED = 'The picture could not be loaded.'

type Answer = { url: string } | { message: string }
type Shown = Answer & { role: string; time: number }

async function load(path: string, signal: AbortSignal): Promise<Answer | null> {
  let answer: { blob: Blob } | { message: string }
  try {
    const response = await fetch(apiUrl(path), { credentials: 'include', signal })
    if (response.ok) {
      answer = { blob: await response.blob() }
    } else {
      const body = (await response.json().catch(() => null)) as { detail?: unknown } | null
      answer = { message: typeof body?.detail === 'string' ? body.detail : FAILED }
    }
  } catch {
    answer = { message: FAILED }
  }
  if (signal.aborted) return null // no longer wanted
  return 'blob' in answer ? { url: URL.createObjectURL(answer.blob) } : answer
}

const name = (role: string) => `${role[0]!.toUpperCase()}${role.slice(1).replace('_', ' ')}`

/** One camera's picture at the playhead. It owns no time: it shows what `time` asks for. */
export default function TeslaPicture({ path, cameras, time, end, running, visible }: {
  path: string // of the drive
  cameras: string[]
  time: number
  end: number // the window does not hold its end
  running: boolean
  visible: boolean
}) {
  const [picked, setPicked] = useState(cameras[0]!)
  const role = cameras.includes(picked) ? picked : cameras[0]!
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

  useEffect(() => {
    const url = shown && 'url' in shown ? shown.url : null
    return () => {
      if (url) URL.revokeObjectURL(url)
    }
  }, [shown])

  const current = shown?.role === role ? shown : null
  const what = current && `${name(role)} camera at ${formatTime(current.time)}`
  return (
    <>
      <label className="flex items-center gap-2" style={{ marginBottom: 8 }}>
        Camera
        <select
          value={role}
          onChange={(e) => setPicked(e.target.value)}
          style={{ minHeight: 28, background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--border)' }}
        >
          {cameras.map((camera) => <option key={camera} value={camera}>{name(camera)}</option>)}
        </select>
      </label>
      {!current && <p role="status" style={{ color: 'var(--text-muted)' }}>Reading the picture…</p>}
      {current && 'url' in current && (
        <figure style={{ margin: 0 }}>
          <img src={current.url} alt={what!} style={{ display: 'block', width: '100%', height: 'auto', border: '1px solid var(--border)' }} />
          <figcaption className="text-xs" style={{ color: 'var(--text-muted)', marginTop: 4 }}>{what}</figcaption>
        </figure>
      )}
      {current && 'message' in current && <p>{`${what}: ${current.message}`}</p>}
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
  const answer = await load(`${path}/picture?role=${role}&t_us=${t}`, signal)
  if (answer) show({ ...answer, role, time })
}
