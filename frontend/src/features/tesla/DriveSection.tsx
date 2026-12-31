import { useState, type ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, patch, post } from '../../shared/api/client'
import Button from '../../shared/components/Button'
import Progress from '../../shared/components/Progress'
import { countOf } from '../../shared/utils/count'
import { formatMoment } from '../../shared/utils/day'
import Cameras from './Cameras'
import DriveStrip from './DriveStrip'
import { MinuteTable } from './MinuteTiming'
import { formatTime, parseTime } from './time'
import { timingWords } from './timingWords'
import {
  ROLES, isMeasuring, teslaDrivesKey, teslaTimingKey, useTeslaDrives, useTeslaTiming,
  type TeslaDrive, type TeslaTiming,
} from './useTeslaCapture'
import WindowAnswer from './WindowAnswer'

interface Range { start: string; end: string }
type Draft = Range | undefined
type SetDraft = (update: (old: Draft) => Draft) => void

const STATES: Record<TeslaTiming['state'], string> = {
  not_measured: 'This drive is not measured yet.',
  pending: 'The measurement is waiting to start.',
  running: 'Measuring…',
  complete: 'This drive is measured.',
  failed: 'The measurement failed.',
  cancelled: 'The measurement was cancelled.',
  interrupted: 'The measurement was interrupted.',
  measure_again: 'This drive has to be measured again.',
}

function stateWord(drive: TeslaDrive) {
  const state = drive.measurement_state
  if (isMeasuring(state)) return 'measuring'
  if (state === 'failed' || state === 'interrupted') return 'failed'
  if (drive.window_saved) return 'window saved'
  if (state === 'complete') return 'measured'
  return state.replace(/_/g, ' ')
}

/** After anything that changes a drive: drop answers still on their way, then ask again. */
function useRefresh(sessionId: number, digest: string) {
  const qc = useQueryClient()
  return async () => {
    const keys = [teslaDrivesKey(sessionId), teslaTimingKey(sessionId, digest)]
    await Promise.all(keys.map((queryKey) => qc.cancelQueries({ queryKey })))
    await Promise.all(keys.map((queryKey) => qc.invalidateQueries({ queryKey })))
  }
}

/** The chosen part: as edited, else as saved, else the longest a scene can use. */
function rangeOf({ window, duration_us: duration, max_scene_us: scene }: TeslaTiming, draft: Draft) {
  const saved = window && { start: formatTime(window.start_us), end: formatTime(window.end_us) }
  const range = draft ?? saved ?? { start: formatTime(0), end: formatTime(Math.min(duration, scene)) }
  return { range, saved, start: parseTime(range.start), end: parseTime(range.end) }
}

function problemWith(start: number | null, end: number | null, duration: number, longest: number) {
  if (start === null || end === null) return 'Write times as minutes:seconds, for example 01:30.5.'
  if (end <= start) return 'The end must be after the start.'
  if (end > duration) return `The drive ends at ${formatTime(duration)}.`
  if (end - start > longest) return `The window can be at most ${formatTime(longest)} long.`
  return null
}

/** The part to use: chosen on the strip or typed, saved only on request. */
function Part({ sessionId, path, timing, draft, setDraft, time, setTime }: {
  sessionId: number
  path: string | null
  timing: TeslaTiming
  draft: Draft
  setDraft: SetDraft
  time: number | null
  setTime: (us: number) => void
}) {
  const qc = useQueryClient()
  const refresh = useRefresh(sessionId, timing.digest)
  const key = teslaTimingKey(sessionId, timing.digest)
  const [problem, setProblem] = useState<string | null>(null)
  const { window: kept, max_window_us: longest, max_scene_us: scene, duration_us: duration } = timing
  const { range, saved, start, end } = rangeOf(timing, draft)
  const invalid = problemWith(start, end, duration, longest)
  const unsaved = !saved || start !== parseTime(saved.start) || end !== parseTime(saved.end)
  const long = !invalid && end! - start! > scene

  // The side being moved is what one looks at.
  const change = (side: keyof Range, text: string) => {
    setDraft(() => ({ ...range, [side]: text }))
    const us = parseTime(text)
    if (us !== null) setTime(us)
  }

  const save = useMutation({
    mutationFn: (sent: { start_us: number; end_us: number; measurement: string; range: Range }) =>
      patch<NonNullable<TeslaTiming['window']>>(`/sessions/${sessionId}/tesla/drives/${timing.digest}/window`, {
        start_us: sent.start_us, end_us: sent.end_us, measurement: sent.measurement,
      }),
    onMutate: () => setProblem(null),
    onSuccess: async (answer, sent) => {
      await qc.cancelQueries({ queryKey: key })
      qc.setQueryData<TeslaTiming>(key, (old) => old && { ...old, window: answer })
      // Unless it was edited while the answer was on its way.
      setDraft((now) => (now?.start === sent.range.start && now.end === sent.range.end ? undefined : now))
      await refresh()
    },
    onError: async (error, sent) => {
      await refresh()
      const changed =
        error instanceof ApiError && error.status === 409 &&
        qc.getQueryData<TeslaTiming>(key)?.measurement !== sent.measurement
      setProblem(
        changed
          ? 'The drive was measured again since. The new result is loaded and your range is kept. Save again.'
          : error.message,
      )
    },
  })

  const field = (side: keyof Range, name: string) => (
    <label>
      <span className="fm-muted">{name}</span>
      <input
        type="text"
        aria-label={`${name} time`}
        inputMode="numeric"
        value={range[side]}
        onChange={(e) => change(side, e.target.value)}
      />
    </label>
  )
  const missing = ROLES.filter(([role]) => !timing.cameras.includes(role)).map(([, name]) => name.toLowerCase())
  return (
    <section aria-labelledby="part-to-use" className="fm-part-choice">
      <div className="fm-part-head">
        <h2 id="part-to-use">Part to use</h2>
        {field('start', 'Start')}
        {field('end', 'End')}
        {start !== null && end !== null && end > start && (
          <span className="fm-muted">{`Length ${formatTime(end - start)} of ${formatTime(duration)}`}</span>
        )}
        <div role="status">
          {invalid
            ? <span style={{ color: 'var(--danger)' }}>{invalid}</span>
            : save.isPending
              ? 'Saving…'
              : unsaved
                ? `Not saved yet.${missing.length > 0
                  ? ` A 3D scene needs all six cameras; this drive has no ${missing.join(' and no ')}. Route can show it.`
                  : long ? ' Too long for a 3D scene, but Route can show it.' : ''}`
                : <WindowAnswer window={kept!} blocker={timing.window_blocker} />}
        </div>
        <Button
          variant="ghost"
          disabled={!!invalid || save.isPending}
          onClick={() => save.mutate({ start_us: start!, end_us: end!, measurement: timing.measurement!, range })}
        >
          Save window
        </Button>
      </div>
      {problem && <p role="alert" style={{ color: 'var(--danger)' }}>{problem}</p>}
      <DriveStrip
        path={path}
        role={timing.cameras[0] ?? 'front'}
        duration={duration}
        time={time ?? 0}
        onTime={setTime}
        part={{ start, end, onStart: (us) => change('start', formatTime(us)), onEnd: (us) => change('end', formatTime(us)) }}
      />
      <p className="fm-muted text-xs">
        {`A 3D scene uses up to ${scene / 1e6} seconds. Route can show up to ${longest / 60e6} minutes. `}
        Whether this computer can build a scene is on Reconstruct.
      </p>
    </section>
  )
}

function Drive({ sessionId, drive, connected, canMeasure, draft, setDraft }: { sessionId: number; drive: TeslaDrive; connected: boolean; canMeasure: boolean; draft: Draft; setDraft: SetDraft }) {
  const { data: timing, error } = useTeslaTiming(sessionId, drive)
  const refresh = useRefresh(sessionId, drive.digest)
  const run = useMutation({ mutationFn: (path: string) => post(path), onSettled: refresh })
  const [time, setTime] = useState<number | null>(null)
  // The second click of a double click would land on the button that took this one's place.
  const once = (path: string) => (e: React.MouseEvent) => {
    if (e.detail < 2) run.mutate(path)
  }

  if (!timing) {
    return error ? <p role="alert" style={{ color: 'var(--danger)' }}>{error.message}</p> : <p className="fm-muted">Loading the drive…</p>
  }
  const path = `/sessions/${sessionId}/tesla/drives/${drive.digest}`
  const pictures = connected ? path : null
  const busy = isMeasuring(timing.state)
  const measured = timing.measurement !== null
  const { duration_us: duration } = timing
  const { start, end } = rangeOf(timing, measured ? draft : undefined)
  // Until one is chosen: the middle of the part, or of the drive.
  const middle = measured && start !== null && end !== null ? (start + end) / 2 : duration / 2
  const shown = Math.floor(Math.min(time ?? middle, duration - 1))
  const [headline, ...rest] = measured ? timingWords(timing.minutes) : [STATES[timing.state]]
  return (
    <>
      <Cameras key={timing.measurement} path={pictures} timing={timing} time={shown}>
        <div role="status">
          <p className="fm-headline">{headline}</p>
          {measured && timing.state !== 'complete' && <p>{`${STATES[timing.state]} The earlier result is shown here.`}</p>}
          {timing.state !== 'cancelled' && timing.error && <p style={{ color: 'var(--danger)' }}>{timing.error}</p>}
        </div>
        {rest.map((text) => <p key={text} className="fm-muted">{text}</p>)}
        {busy && <Progress label="Measurement progress" />}
        {!measured && !busy && (
          <p className="fm-muted">
            Each camera counts from the start of its own file, so these pictures may be from slightly
            different moments. Measuring lines the cameras up. It takes about 5 seconds per recorded
            minute on a Mac.
          </p>
        )}
        {busy ? (
          <Button variant="ghost" disabled={run.isPending} onClick={once(`/jobs/queue/${timing.job_id}/cancel`)}>
            Cancel measurement
          </Button>
        ) : (
          <Button
            variant={measured ? 'quiet' : 'ghost'}
            disabled={run.isPending || !canMeasure}
            onClick={once(`${path}/timing`)}
          >
            {measured ? 'Measure again' : 'Measure timing'}
          </Button>
        )}
        {run.error && <p role="alert" style={{ color: 'var(--danger)' }}>{run.error.message}</p>}
      </Cameras>
      {measured ? (
        <Part
          key={timing.measurement}
          sessionId={sessionId}
          path={pictures}
          timing={timing}
          draft={draft}
          setDraft={setDraft}
          time={shown}
          setTime={setTime}
        />
      ) : duration > 0 && (
        <DriveStrip path={pictures} role={timing.cameras[0] ?? 'front'} duration={duration} time={shown} onTime={setTime} />
      )}
      {measured && (
        <details>
          <summary>Timing of each camera</summary>
          <MinuteTable minutes={timing.minutes} />
        </details>
      )}
    </>
  )
}

/** The drives found in the clips: pick one, look at it, measure it, choose the part to use. */
export default function DriveSection({ sessionId, inspected, connected, canMeasure, tools }: {
  sessionId: number
  inspected: string | null
  /** The files are there to read. */
  connected: boolean
  canMeasure: boolean
  /** Beside the drives: what the clips are as a whole. */
  tools: ReactNode
}) {
  const { data, error } = useTeslaDrives(sessionId, inspected)
  const [picked, setPicked] = useState<string | null>(null)
  // Kept per drive, so that a look at another drive loses nothing.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const drives = data?.drives ?? []
  const drive = drives.find((d) => d.digest === picked) ?? drives.find((d) => d.window_saved) ?? drives[0]
  // Settle on the first answer, so that a later one cannot move the choice.
  if (drive && picked !== drive.digest) setPicked(drive.digest)

  return (
    <>
      <div className="fm-toolbar">
        {drives.length > 0 && (
          <div className="fm-filter" role="group" aria-label="Drive">
            {drives.map((d) => (
              <button
                key={d.digest}
                type="button"
                className="fm-option"
                aria-pressed={d.digest === drive?.digest}
                onClick={() => setPicked(d.digest)}
              >
                {formatMoment(d.start_time)}{' '}
                <span>{[countOf(d.minutes, 'minute'), stateWord(d), d.event].filter(Boolean).join(', ')}</span>
              </button>
            ))}
          </div>
        )}
        {tools}
      </div>
      {error && <p role="alert" style={{ color: 'var(--danger)' }}>{error.message}</p>}
      {drive && (
        <Drive
          key={drive.digest}
          sessionId={sessionId}
          drive={drive}
          connected={connected}
          canMeasure={canMeasure}
          draft={drafts[drive.digest]}
          setDraft={(update) => setDrafts((all) => ({ ...all, [drive.digest]: update(all[drive.digest]) }))}
        />
      )}
    </>
  )
}
