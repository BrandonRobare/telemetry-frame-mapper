import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import { Caution } from '../../shared/components/Badge'
import Button from '../../shared/components/Button'
import TabHeader from '../../shared/components/TabHeader'
import { useMapStore } from '../../shared/stores/mapStore'
import type { components } from '../../types/api.generated'
import TeslaPicture from './TeslaPicture'
import { formatTime } from './time'
import { driveName, useTeslaCapture, useTeslaDrives } from './useTeslaCapture'

type Route = components['schemas']['TeslaRouteOut']
type Segment = Route['segments'][number]
type Sample = Segment['samples'][number]
type Placed = Sample & { east_m: number; north_m: number }

const muted = { color: 'var(--text-muted)' }
const TICK_MS = 100
const FOLLOW_M = 60 // across the drawing while it follows the car

const placed = (s: Sample): s is Placed => s.east_m !== null && s.north_m !== null

/** What was recorded at `t`: null between segments. Only position and heading move between samples. */
function sampleAt(segments: Segment[], t: number): Sample | null {
  const segment = segments.find((s) => t >= s.start_us && t <= s.end_us)
  if (!segment) return null
  const { samples } = segment
  const next = samples.findIndex((s) => s.t_us > t)
  const a = samples[next === -1 ? samples.length - 1 : Math.max(0, next - 1)]!
  const b = next > 0 ? samples[next]! : null
  if (!b) return a
  const f = (t - a.t_us) / (b.t_us - a.t_us)
  const between = (from: number, to: number) => from + (to - from) * f
  let { east_m, north_m, heading_deg } = a
  if (placed(a) && placed(b)) {
    east_m = between(a.east_m, b.east_m)
    north_m = between(a.north_m, b.north_m)
  }
  if (heading_deg !== null && b.heading_deg !== null) {
    const turn = ((b.heading_deg - heading_deg + 540) % 360) - 180 // the short way round
    heading_deg = (heading_deg + turn * f + 360) % 360
  }
  return { ...a, east_m, north_m, heading_deg }
}

/** The stretches of a segment that have a position, each drawn as one line. */
function lines(segment: Segment): Placed[][] {
  const out: Placed[][] = [[]]
  for (const sample of segment.samples) {
    if (placed(sample)) out[out.length - 1]!.push(sample)
    else out.push([])
  }
  return out.filter((line) => line.length > 0)
}

/** The longest of 1, 2 or 5 times a power of ten that is not longer than `most`. */
function round125(most: number) {
  const power = 10 ** Math.floor(Math.log10(most))
  return power * (most >= 5 * power ? 5 : most >= 2 * power ? 2 : 1)
}

/** North up, one scale for both axes. Units are metres, y grows southwards. */
function Drawing({ segments, at, time, follow }: { segments: Segment[]; at: Sample | null; time: number; follow: boolean }) {
  const drawn = segments.flatMap(lines)
  const all = drawn.flat()
  const east = all.map((s) => s.east_m)
  const north = all.map((s) => s.north_m)
  const [left, right] = [Math.min(...east), Math.max(...east)]
  const [low, high] = [Math.min(...north), Math.max(...north)]
  // Never closer than 20 m across, so the scatter of a standing car does not look like a drive.
  const whole = Math.max(right - left, high - low, 20) * 1.3
  // While the car has no position, following stays where it last had one.
  const car = at && placed(at) ? at : (all.filter((s) => s.t_us <= time).at(-1) ?? all[0]!)
  const size = follow ? Math.min(FOLLOW_M, whole / 2) : whole // closer even on a short drive
  const x = (follow ? car.east_m : (left + right) / 2) - size / 2
  const y = -(follow ? car.north_m : (low + high) / 2) - size / 2
  const unit = size / 100
  const bar = round125(size / 4)
  const first = all[0]!
  const last = all[all.length - 1]!
  const text = { fontSize: unit * 3.5, fill: 'var(--text)' }
  return (
    <svg
      role="img"
      aria-label={`Route from above, north up. The scale bar is ${bar} metres.`}
      viewBox={`${x} ${y} ${size} ${size}`}
      style={{ display: 'block', width: '100%', maxWidth: 'min(560px, max(280px, 55vh))', aspectRatio: '1', background: 'var(--surface)', border: '1px solid var(--border)' }}
    >
      {drawn.map((line) =>
        line.length > 1 ? (
          <polyline
            key={line[0]!.t_us}
            points={line.map((s) => `${s.east_m},${-s.north_m}`).join(' ')}
            fill="none"
            stroke="var(--accent)"
            strokeWidth={unit * 0.8}
            strokeLinejoin="round"
          />
        ) : (
          <circle key={line[0]!.t_us} cx={line[0]!.east_m} cy={-line[0]!.north_m} r={unit * 0.6} fill="var(--accent)" />
        ),
      )}
      <circle cx={first.east_m} cy={-first.north_m} r={unit * 1.6} fill="var(--surface)" stroke="var(--text)" strokeWidth={unit * 0.6} />
      <text x={first.east_m + unit * 3} y={-first.north_m + unit * 4} style={text}>Start</text>
      <rect x={last.east_m - unit * 1.4} y={-last.north_m - unit * 1.4} width={unit * 2.8} height={unit * 2.8} fill="var(--text)" />
      <text x={last.east_m + unit * 3} y={-last.north_m - unit * 2} style={text}>End</text>
      {at && placed(at) && (
        <g data-testid="playhead" transform={`translate(${at.east_m} ${-at.north_m}) rotate(${at.heading_deg ?? 0})`}>
          {at.heading_deg === null ? (
            <circle r={unit * 2} fill="var(--mark)" stroke="var(--mark-line)" strokeWidth={unit * 0.5} />
          ) : (
            <path d={`M0 ${-unit * 3.5} L${unit * 2.2} ${unit * 2.5} L0 ${unit} L${-unit * 2.2} ${unit * 2.5} Z`} fill="var(--mark)" stroke="var(--mark-line)" strokeWidth={unit * 0.5} />
          )}
        </g>
      )}
      <line x1={x + unit * 4} y1={y + size - unit * 5} x2={x + unit * 4 + bar} y2={y + size - unit * 5} stroke="var(--text)" strokeWidth={unit * 0.8} />
      <text x={x + unit * 4} y={y + size - unit * 7} style={text}>{`${bar} m`}</text>
      <text x={x + size - unit * 8} y={y + unit * 6} style={text}>N ↑</text>
    </svg>
  )
}

const word = (text: string) => text[0]!.toUpperCase() + text.slice(1)

function Values({ time, at }: { time: number; at: Sample | null }) {
  const missing = 'not recorded'
  const rows: [string, string][] = [['Time', formatTime(time)]]
  if (at) {
    rows.push(
      ['Speed', at.speed_mps === null ? missing : `${Math.round(Math.abs(at.speed_mps) * 3.6)} km/h`],
      ['Heading', at.heading_deg === null ? missing : `${Math.round(at.heading_deg) % 360}°`],
      ['Gear', at.gear === null ? missing : word(at.gear)],
    )
  }
  return (
    <>
      <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: 12, margin: '8px 0' }}>
        {rows.map(([name, text]) => (
          <div key={name} style={{ display: 'contents' }}>
            <dt style={muted}>{name}</dt>
            <dd style={{ margin: 0 }}>{text}</dd>
          </div>
        ))}
      </dl>
      {!at && <p style={{ margin: '8px 0' }}>Nothing was recorded at this time.</p>}
    </>
  )
}

/** The drawing and the one playhead that everything here follows. */
function Playback({ route, path, visible }: { route: Route; path: string; visible: boolean }) {
  const start = route.start_us!
  const end = route.end_us!
  const [head, setHead] = useState(start)
  const [playing, setPlaying] = useState(false)
  const [follow, setFollow] = useState(false)
  // Leaving the panel stops it for good: coming back must not start anything.
  if (playing && !visible) setPlaying(false)
  const time = Math.min(Math.max(head, start), end)
  const running = playing && visible && time < end

  useEffect(() => {
    if (!running) return
    let before = Date.now()
    const timer = setInterval(() => {
      const now = Date.now()
      const passed = (now - before) * 1000
      before = now
      setHead((value) => Math.min(value + passed, end))
    }, TICK_MS)
    return () => clearInterval(timer)
  }, [running, end])

  const toggle = () => {
    if (!running && time >= end) setHead(start)
    setPlaying(!running)
  }
  const at = sampleAt(route.segments, time)
  return (
    <div className="flex flex-wrap items-start gap-4">
      <div style={{ flex: '1 1 300px', minWidth: 0, maxWidth: 560 }}>
        {route.has_position ? (
          <Drawing segments={route.segments} at={at} time={time} follow={follow} />
        ) : (
          <p>No position was recorded in this window, so there is no route to draw.</p>
        )}
        <div className="flex items-center gap-2 flex-wrap" style={{ marginTop: 8, maxWidth: 560 }}>
          <Button size="sm" onClick={toggle}>{running ? 'Pause' : 'Play'}</Button>
          <input
            type="range"
            aria-label="Time in the window"
            aria-valuetext={formatTime(time)}
            min={start}
            max={end}
            step={100_000}
            value={time}
            onChange={(e) => setHead(Number(e.target.value))}
            style={{ flex: 1, minWidth: 140, minHeight: 24 }}
          />
          {route.has_position && (
            <Button size="sm" variant={follow ? 'primary' : 'ghost'} aria-pressed={follow} onClick={() => setFollow(!follow)}>
              Follow car
            </Button>
          )}
        </div>
        <Values time={time} at={at} />
        {route.gaps.length > 0 && (
          <p className="text-xs" style={muted}>
            {`Nothing was recorded from ${route.gaps.map(([a, b]) => `${formatTime(a)} to ${formatTime(b)}`).join(', ')}.`}
          </p>
        )}
      </div>
      {route.cameras.length > 0 && (
        <div style={{ flex: '1 1 300px', minWidth: 0, maxWidth: 640 }}>
          <TeslaPicture path={path} cameras={route.cameras} time={time} end={end} running={running} visible={visible} />
        </div>
      )}
    </div>
  )
}

/** One drive's route, read from the recordings each time it is opened and kept nowhere. */
function DriveRoute({ sessionId, digest, visible }: { sessionId: number; digest: string; visible: boolean }) {
  const path = `/sessions/${sessionId}/tesla/drives/${digest}`
  const { data, error, isFetching, refetch } = useQuery({
    queryKey: ['tesla-route', sessionId, digest],
    queryFn: () => get<Route>(`${path}/route`),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const again = (
    <Button variant="ghost" size="sm" disabled={isFetching} onClick={() => void refetch()}>Try again</Button>
  )
  if (error) {
    return (
      <>
        <p role="alert" style={{ color: 'var(--danger)' }}>{error.message}</p>
        {again}
      </>
    )
  }
  if (!data) return <p role="status" style={muted}>Reading the recordings…</p>
  if (data.state !== 'ok') {
    return (
      <>
        <Caution role="status">{data.message}</Caution>
        {again}
      </>
    )
  }
  return <Playback route={data} path={path} visible={visible} />
}

function SessionRoute({ sessionId, visible }: { sessionId: number; visible: boolean }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const capture = useTeslaCapture(sessionId)
  const found = capture.data?.pages[0]
  const drives = useTeslaDrives(sessionId, found?.manifest_state === 'ready' ? found.digest : null)
  const [picked, setPicked] = useState<string | null>(null)
  const saved = drives.data?.drives.filter((d) => d.window_saved) ?? []
  const drive = saved.find((d) => d.digest === picked) ?? saved[0]
  const error = capture.error ?? drives.error

  if (error) return <p role="alert" style={{ color: 'var(--danger)' }}>{error.message}</p>
  if (!found || (found.manifest_state === 'ready' && !drives.data)) return <p style={muted}>Loading…</p>
  if (!drive) {
    return (
      <>
        <p>No window is saved yet. Measure a drive and choose a window under Clips.</p>
        <Button size="sm" onClick={() => setRequestedTab('review')}>Open Clips</Button>
      </>
    )
  }
  return (
    <>
      {saved.length === 1 ? (
        <p style={muted}>{driveName(drive)}</p>
      ) : (
        <fieldset style={{ border: 0, margin: '0 0 8px', padding: 0, maxHeight: 120, overflowY: 'auto' }}>
          <legend className="sr-only">Drive</legend>
          {saved.map((d) => (
            <label key={d.digest} className="flex items-center gap-2" style={{ minHeight: 24, cursor: 'pointer' }}>
              <input type="radio" name="tesla-route-drive" checked={d.digest === drive.digest} onChange={() => setPicked(d.digest)} />
              {driveName(d)}
            </label>
          ))}
        </fieldset>
      )}
      <DriveRoute key={drive.digest} sessionId={sessionId} digest={drive.digest} visible={visible} />
    </>
  )
}

/** View of a Tesla session: the route of a saved window, drawn here without any map. */
export default function TeslaRoute({ visible }: { visible: boolean }) {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  return (
    <div className="flex flex-col flex-1 min-w-0 overflow-hidden">
      <TabHeader title="Route" description="Where the car went in the saved window, and what a camera saw." />
      <div className="flex-1 overflow-y-auto p-4 text-sm" style={{ color: 'var(--text)' }}>
        {sessionId !== null && <SessionRoute key={sessionId} sessionId={sessionId} visible={visible} />}
      </div>
    </div>
  )
}
