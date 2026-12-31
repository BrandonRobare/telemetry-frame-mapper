import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import { Caution } from '../../shared/components/Badge'
import Button from '../../shared/components/Button'
import EmptyState from '../../shared/components/EmptyState'
import { Icon } from '../../shared/components/Icon'
import { OpenButton, Over, OverPanel } from '../../shared/components/Over'
import ReadError from '../../shared/components/ReadError'
import { useOver } from '../../shared/components/useOver'
import { useSize } from '../../shared/hooks/useSize'
import { useMapStore } from '../../shared/stores/mapStore'
import { capital } from '../../shared/utils/capital'
import type { components } from '../../types/api.generated'
import TeslaPicture from './TeslaPicture'
import { formatTime } from './time'
import { driveName, useTeslaCapture, useTeslaDrives } from './useTeslaCapture'

type Route = components['schemas']['TeslaRouteOut']
type Segment = Route['segments'][number]
type Sample = Segment['samples'][number]
type Placed = Sample & { east_m: number; north_m: number }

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

/** North up, one scale for both axes. In pixels of its own size, so that words and lines keep theirs. */
function Drawing({ segments, at, time, follow }: { segments: Segment[]; at: Sample | null; time: number; follow: boolean }) {
  const box = useRef<SVGSVGElement>(null)
  const [{ width, height }, setSize] = useState({ width: 520, height: 520 })
  useSize(box, (width, height) => setSize({ width, height }))
  const drawn = segments.flatMap(lines)
  const all = drawn.flat()
  const east = all.map((s) => s.east_m)
  const north = all.map((s) => s.north_m)
  const [left, right] = [Math.min(...east), Math.max(...east)]
  const [low, high] = [Math.min(...north), Math.max(...north)]
  // Never closer than 20 m across, so the scatter of a standing car does not look like a drive.
  const whole = Math.min(width / Math.max(right - left, 20), height / Math.max(high - low, 20)) / 1.3
  // While the car has no position, following stays where it last had one.
  const car = at && placed(at) ? at : (all.filter((s) => s.t_us <= time).at(-1) ?? all[0]!)
  const scale = follow ? Math.max(Math.min(width, height) / FOLLOW_M, whole * 2) : whole // closer even on a short drive
  const [middleEast, middleNorth] = follow ? [car.east_m, car.north_m] : [(left + right) / 2, (low + high) / 2]
  const x = (s: Placed) => width / 2 + (s.east_m - middleEast) * scale
  const y = (s: Placed) => height / 2 - (s.north_m - middleNorth) * scale
  const bar = round125(Math.min(width, height) / 4 / scale)
  const first = all[0]!
  const last = all[all.length - 1]!
  return (
    <svg
      ref={box} role="img" className="fm-over-free fm-route"
      aria-label={`Route from above, north up. The scale bar is ${bar} metres.`}
    >
      {drawn.map((line) =>
        line.length > 1 ? (
          <polyline key={line[0]!.t_us} points={line.map((s) => `${x(s)},${y(s)}`).join(' ')} />
        ) : (
          <circle key={line[0]!.t_us} cx={x(line[0]!)} cy={y(line[0]!)} r="3" fill="var(--accent)" />
        ),
      )}
      <circle cx={x(first)} cy={y(first)} r="8" fill="var(--surface)" stroke="var(--text)" strokeWidth="3" />
      <text x={x(first) + 16} y={y(first) + 20}>Start</text>
      <rect x={x(last) - 7} y={y(last) - 7} width="14" height="14" fill="var(--text)" />
      <text x={x(last) + 16} y={y(last) - 10}>End</text>
      {at && placed(at) && (
        <g
          data-testid="playhead" transform={`translate(${x(at)} ${y(at)}) rotate(${at.heading_deg ?? 0})`}
          fill="var(--mark)" stroke="var(--mark-line)" strokeWidth="2.5"
        >
          {at.heading_deg === null ? <circle r="10" /> : <path d="M0 -18 12 13 0 6 -12 13Z" />}
        </g>
      )}
      <path d={`M2 ${height - 4}h${bar * scale}`} stroke="var(--text)" strokeWidth="3" />
      <text x="2" y={height - 12}>{`${bar} m`}</text>
      <text x={width - 26} y="16">N ↑</text>
    </svg>
  )
}

/** What the car recorded. */
function Values({ at }: { at: Sample | null }) {
  if (!at) return <p>Nothing was recorded at this time.</p>
  const rows: [string, string | null][] = [
    ['Speed', at.speed_mps === null ? null : `${Math.round(Math.abs(at.speed_mps) * 3.6)} km/h`],
    ['Heading', at.heading_deg === null ? null : `${Math.round(at.heading_deg) % 360}°`],
    ['Gear', at.gear === null ? null : capital(at.gear)],
  ]
  return (
    <dl className="fm-numbers">
      {rows.map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value ?? 'Not recorded'}</dd>
        </div>
      ))}
    </dl>
  )
}

function Follow({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  const { close } = useOver()
  return (
    <Button variant="quiet" aria-pressed={on} onClick={() => { onChange(!on); close() }}>
      <Icon name="pin" />Follow car
    </Button>
  )
}

/** The panels on the drawing: which drive it is, what is known of it, and what was recorded at the playhead. */
function Panels({ choice, gaps, follow, card }: { choice: ReactNode; gaps?: ReactNode; follow?: ReactNode; card?: ReactNode }) {
  const { narrow, open, close } = useOver()
  return (
    <>
      <div className="fm-over-side">
        {narrow && <OpenButton name="drive" at="top"><Icon name="film" />Drive</OpenButton>}
        {narrow && open === 'drive' && (
          <OverPanel title="Drive" onClose={close}>
            <div className="fm-line">{choice}</div>
            {gaps}
            <div className="fm-rows">{follow}</div>
          </OverPanel>
        )}
        {!narrow && <div className="fm-over-foot"><div className="fm-panel fm-line">{choice}{follow}</div></div>}
      </div>
      <div className="fm-over-side">
        {!(narrow && open === 'drive') && card}
        {!narrow && gaps && <div className="fm-panel fm-over-notice">{gaps}</div>}
      </div>
    </>
  )
}

const START = { head: 0, playing: false, follow: false, camera: null as string | null }

/** One drive's route, read from the recordings each time it is opened and kept nowhere, and the one playhead
    that everything here follows. The panels stay when another drive is chosen, and with them the focus. */
function DriveRoute({ sessionId, digest, visible, choice }: {
  sessionId: number; digest: string; visible: boolean; choice: ReactNode
}) {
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
  const route = data?.state === 'ok' && !error ? data : null
  const start = route?.start_us ?? 0
  const end = route?.end_us ?? 0
  const [now, setNow] = useState({ ...START, digest })
  if (now.digest !== digest) setNow({ ...START, digest })
  // Leaving the panel stops it for good: coming back must not start anything.
  else if (now.playing && !visible) setNow({ ...now, playing: false })
  const time = Math.min(Math.max(now.head, start), end)
  const running = now.playing && visible && time < end

  useEffect(() => {
    if (!running) return
    let before = Date.now()
    const timer = setInterval(() => {
      const clock = Date.now()
      const passed = (clock - before) * 1000
      before = clock
      setNow((now) => ({ ...now, head: Math.min(Math.max(now.head, start) + passed, end) }))
    }, TICK_MS)
    return () => clearInterval(timer)
  }, [running, start, end])

  const at = route && sampleAt(route.segments, time)
  return (
    <>
      {!route && (
        <div className="fm-scene-cover">
          {error ? <p role="alert">{error.message}</p>
            : data ? <Caution role="status">{data.message}</Caution>
              : <p role="status">Reading the recordings…</p>}
          {(error ?? data) && <Button variant="ghost" disabled={isFetching} onClick={() => void refetch()}>Try again</Button>}
        </div>
      )}
      <Over>
        {route && (route.has_position
          ? <Drawing segments={route.segments} at={at} time={time} follow={now.follow} />
          : <p className="fm-over-free">No position was recorded in this window, so there is no route to draw.</p>)}
        <Panels
          choice={choice}
          gaps={route && route.gaps.length > 0 && (
            <p>{`Nothing was recorded from ${route.gaps.map(([a, b]) => `${formatTime(a)} to ${formatTime(b)}`).join(', ')}.`}</p>
          )}
          follow={route?.has_position && <Follow on={now.follow} onChange={(follow) => setNow({ ...now, follow })} />}
          card={route && (
            <section aria-label="At this time" className="fm-panel fm-photo-card fm-drive-card">
              {route.cameras.length > 0 && (
                <TeslaPicture
                  key={digest} path={path} cameras={route.cameras} time={time} end={end} running={running} visible={visible}
                  picked={now.camera} onPick={(camera) => setNow({ ...now, camera })}
                />
              )}
              <Values at={at} />
            </section>
          )}
        />
        {route && (
          <div className="fm-panel fm-line fm-over-wide">
            <Button
              variant="quiet"
              onClick={() => setNow({ ...now, head: !running && time >= end ? start : time, playing: !running })}
            >
              <Icon name={running ? 'pause' : 'play'} />{running ? 'Pause' : 'Play'}
            </Button>
            <input
              type="range" aria-label="Time in the window" aria-valuetext={formatTime(time)}
              min={start} max={end} step={100_000} value={time}
              onChange={(e) => setNow({ ...now, head: Number(e.target.value) })}
            />
            <span className="fm-number">{formatTime(time)}</span>
          </div>
        )}
      </Over>
    </>
  )
}

function SessionRoute({ sessionId, visible }: { sessionId: number; visible: boolean }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const capture = useTeslaCapture(sessionId)
  const found = capture.data?.pages[0]
  const drives = useTeslaDrives(sessionId, found?.manifest_state === 'ready' ? found.digest : null)
  const [picked, setPicked] = useState<string | null>(null)
  const saved = drives.data?.drives.filter((d) => d.window_saved) ?? []
  const drive = saved.find((d) => d.digest === picked) ?? saved[0]
  const failed = capture.isLoadingError || drives.isLoadingError
  const loading = !found || (found.manifest_state === 'ready' && !drives.data)

  if (!failed && !loading && !drive) {
    return (
      <EmptyState
        heading="h2"
        title="No route yet"
        description="The route is drawn for the saved window of a drive. Measure a drive and choose a window under Clips."
      >
        <Button variant="ghost" onClick={() => setRequestedTab('review')}>Open Clips</Button>
      </EmptyState>
    )
  }
  return (
    <div className="fm-ground" data-theme="dark">
      {drive ? (
        <DriveRoute
          sessionId={sessionId} digest={drive.digest} visible={visible}
          choice={saved.length > 1 ? (
            <select aria-label="Drive" value={drive.digest} onChange={(e) => setPicked(e.target.value)}>
              {saved.map((d) => <option key={d.digest} value={d.digest}>{driveName(d)}</option>)}
            </select>
          ) : <span className="fm-line-name">{driveName(drive)}</span>}
        />
      ) : (
        <div className="fm-scene-cover">{failed ? <ReadError what="the drives" /> : <p role="status">Loading…</p>}</div>
      )}
    </div>
  )
}

/** View of a Tesla session: the route of a saved window, drawn here without any map. */
export default function TeslaRoute({ visible }: { visible: boolean }) {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  if (sessionId === null) return null
  return (
    <>
      <h1 className="sr-only">Route</h1>
      <SessionRoute key={sessionId} sessionId={sessionId} visible={visible} />
    </>
  )
}
