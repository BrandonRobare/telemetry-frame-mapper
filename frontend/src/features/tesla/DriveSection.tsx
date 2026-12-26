import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, patch, post } from '../../shared/api/client'
import Button from '../../shared/components/Button'
import Progress from '../../shared/components/Progress'
import { MinuteTable, Strip } from './MinuteTiming'
import { formatTime, parseTime } from './time'
import {
  driveName, isMeasuring, teslaDrivesKey, teslaTimingKey, useTeslaDrives, useTeslaTiming,
  type TeslaDrive, type TeslaTiming,
} from './useTeslaCapture'
import WindowAnswer from './WindowAnswer'

interface Range { start: string; end: string }
type Draft = Range | undefined
type SetDraft = (update: (old: Draft) => Draft) => void

const muted = { color: 'var(--text-muted)' }

const STATES: Record<TeslaTiming['state'], string> = {
  not_measured: 'This drive has not been measured.',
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

function problemWith(start: number | null, end: number | null, duration: number, longest: number) {
  if (start === null || end === null) return 'Write times as minutes:seconds, for example 01:30.5.'
  if (end <= start) return 'The end must be after the start.'
  if (end > duration) return `The drive ends at ${formatTime(duration)}.`
  if (end - start > longest) return `The window can be at most ${formatTime(longest)} long.`
  return null
}

function Bound({ name, text, duration, onChange }: { name: string; text: string; duration: number; onChange: (text: string) => void }) {
  const us = parseTime(text)
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <span style={{ width: 40 }} aria-hidden="true">{name}</span>
      <input
        type="range"
        aria-label={name}
        aria-valuetext={us === null ? text : formatTime(us)}
        min={0}
        max={Math.ceil(duration / 1e6)}
        step={1}
        value={us === null ? 0 : Math.round(us / 1e6)}
        onChange={(e) => onChange(formatTime(Math.min(Number(e.target.value) * 1e6, duration)))}
        style={{ flex: 1, minWidth: 140, minHeight: 24, accentColor: 'var(--accent)' }}
      />
      <input
        type="text"
        aria-label={`${name} time`}
        className="fm-control"
        inputMode="numeric"
        value={text}
        onChange={(e) => onChange(e.target.value)}
        style={{ width: 96 }}
      />
    </div>
  )
}

/** The window: chosen on the strip's scale, saved only on request. */
function WindowChoice({ sessionId, timing, draft, setDraft }: { sessionId: number; timing: TeslaTiming; draft: Draft; setDraft: SetDraft }) {
  const qc = useQueryClient()
  const refresh = useRefresh(sessionId, timing.digest)
  const key = teslaTimingKey(sessionId, timing.digest)
  const [problem, setProblem] = useState<string | null>(null)
  const { window: kept, max_window_us: longest, max_scene_us: scene } = timing
  const duration = timing.duration_us!

  const saved = kept && { start: formatTime(kept.start_us), end: formatTime(kept.end_us) }
  const range = draft ?? saved ?? { start: formatTime(0), end: formatTime(Math.min(duration, scene)) }
  const start = parseTime(range.start)
  const end = parseTime(range.end)
  const invalid = problemWith(start, end, duration, longest)
  const unsaved = !saved || start !== parseTime(saved.start) || end !== parseTime(saved.end)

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

  return (
    <section aria-label="Window" style={{ marginTop: 16 }}>
      <h3 className="text-sm font-semibold" style={{ margin: '0 0 6px' }}>Window</h3>
      <p className="text-xs" style={{ ...muted, margin: '0 0 8px' }}>
        {`A 3D scene uses up to ${scene / 1e6} seconds. Route can show up to ${longest / 60e6} minutes.`}
      </p>
      <Strip minutes={timing.minutes} duration={duration} from={start} to={end} />
      <div className="flex flex-col gap-2" style={{ marginTop: 8 }}>
        <Bound name="Start" text={range.start} duration={duration} onChange={(text) => setDraft(() => ({ ...range, start: text }))} />
        <Bound name="End" text={range.end} duration={duration} onChange={(text) => setDraft(() => ({ ...range, end: text }))} />
      </div>
      {start !== null && end !== null && end > start && <p style={{ margin: '6px 0' }}>{`Length: ${formatTime(end - start)}`}</p>}
      {invalid && <p style={{ color: 'var(--danger)', margin: '6px 0' }}>{invalid}</p>}
      <div className="flex items-center gap-2 flex-wrap">
        <Button
          size="sm"
          disabled={!!invalid || save.isPending}
          onClick={() => save.mutate({ start_us: start!, end_us: end!, measurement: timing.measurement!, range })}
        >
          Save window
        </Button>
        {unsaved && <span style={muted}>Not saved yet.</span>}
      </div>
      {problem && <p role="alert" style={{ color: 'var(--danger)' }}>{problem}</p>}
      <div role="status">{kept && <WindowAnswer window={kept} />}</div>
    </section>
  )
}

function Drive({ sessionId, drive, canMeasure, draft, setDraft }: { sessionId: number; drive: TeslaDrive; canMeasure: boolean; draft: Draft; setDraft: SetDraft }) {
  const { data: timing, error } = useTeslaTiming(sessionId, drive)
  const refresh = useRefresh(sessionId, drive.digest)
  const run = useMutation({ mutationFn: (path: string) => post(path), onSettled: refresh })
  // The second click of a double click would land on the button that took this one's place.
  const once = (path: string) => (e: React.MouseEvent) => {
    if (e.detail < 2) run.mutate(path)
  }

  if (!timing) {
    return error ? <p role="alert" style={{ color: 'var(--danger)' }}>{error.message}</p> : <p style={muted}>Loading timing…</p>
  }
  const busy = isMeasuring(timing.state)
  const measured = timing.measurement !== null
  const unaligned = timing.minutes.some((m) => m.cameras.some((c) => c.reason === 'not_enough_evidence'))
  return (
    <>
      <p role="status" style={{ marginBottom: 4 }}>{STATES[timing.state]}</p>
      {timing.state !== 'cancelled' && timing.error && <p style={{ color: 'var(--danger)', margin: '4px 0' }}>{timing.error}</p>}
      {measured && timing.state !== 'complete' && <p style={{ margin: '4px 0' }}>The earlier result is shown below.</p>}
      {busy && <Progress label="Measurement progress" />}
      <p className="text-xs" style={{ ...muted, margin: '4px 0 8px' }}>
        Measuring reads this drive’s clips and works out how its cameras line up. On one Mac it took
        about 5 seconds per recorded minute.
      </p>
      {busy ? (
        <Button variant="ghost" size="sm" disabled={run.isPending} onClick={once(`/jobs/queue/${timing.job_id}/cancel`)}>
          Cancel measurement
        </Button>
      ) : (
        <Button
          variant={measured ? 'ghost' : 'primary'}
          size="sm"
          disabled={run.isPending || !canMeasure}
          onClick={once(`/sessions/${sessionId}/tesla/drives/${drive.digest}/timing`)}
        >
          {measured ? 'Measure again' : 'Measure timing'}
        </Button>
      )}
      {run.error && <p role="alert" style={{ color: 'var(--danger)' }}>{run.error.message}</p>}

      {measured ? (
        <>
          <h3 className="text-sm font-semibold" style={{ margin: '16px 0 6px' }}>What was measured</h3>
          {unaligned && (
            <p className="text-xs" style={{ ...muted, marginTop: 0 }}>
              Parked minutes often cannot be lined up, because their clips carry no telemetry. That is normal.
            </p>
          )}
          <MinuteTable minutes={timing.minutes} />
          <WindowChoice sessionId={sessionId} timing={timing} draft={draft} setDraft={setDraft} />
        </>
      ) : (
        timing.window && <WindowAnswer window={timing.window} />
      )}
    </>
  )
}

/** The drives found in the clips: pick one, measure it, choose a time window of it. */
export default function DriveSection({ sessionId, inspected, canMeasure }: { sessionId: number; inspected: string | null; canMeasure: boolean }) {
  const { data, error } = useTeslaDrives(sessionId, inspected)
  const [picked, setPicked] = useState<string | null>(null)
  // Kept per drive, so that a look at another drive loses nothing.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const drives = data?.drives ?? []
  const drive = drives.find((d) => d.digest === picked) ?? drives.find((d) => d.window_saved) ?? drives[0]
  // Settle on the first answer, so that a later one cannot move the choice.
  if (drive && picked !== drive.digest) setPicked(drive.digest)

  if (error) return <p role="alert" style={{ color: 'var(--danger)' }}>{error.message}</p>
  if (!drive) return null
  return (
    <section aria-label="Drives" style={{ marginBottom: 24 }}>
      <h2 className="text-sm font-semibold" style={{ margin: '0 0 6px' }}>Drives</h2>
      {drives.length === 1 ? (
        <p style={{ margin: 0 }}>{`${driveName(drive)} · ${stateWord(drive)}`}</p>
      ) : (
        <fieldset style={{ border: 0, margin: 0, padding: 0, maxHeight: 180, overflowY: 'auto' }}>
          <legend className="sr-only">Drive</legend>
          {drives.map((d) => (
            <label key={d.digest} className="flex items-center gap-2" style={{ minHeight: 24, cursor: 'pointer' }}>
              <input type="radio" name="tesla-drive" checked={d.digest === drive.digest} onChange={() => setPicked(d.digest)} />
              {`${driveName(d)} · ${stateWord(d)}`}
            </label>
          ))}
        </fieldset>
      )}
      <Drive
        key={drive.digest}
        sessionId={sessionId}
        drive={drive}
        canMeasure={canMeasure}
        draft={drafts[drive.digest]}
        setDraft={(update) => setDrafts((all) => ({ ...all, [drive.digest]: update(all[drive.digest]) }))}
      />
    </section>
  )
}
