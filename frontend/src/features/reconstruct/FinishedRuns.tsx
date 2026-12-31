import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { apiUrl, post } from '../../shared/api/client'
import { StatusBadge } from '../../shared/components/Badge'
import { Button } from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import { Numbers } from '../../shared/components/Numbers'
import Picture from '../../shared/components/Picture'
import ReadError from '../../shared/components/ReadError'
import { formatDuration, reconstructionStatusBadge, runName } from '../../shared/jobs/status'
import { ALIGNMENT_ONLY_MESSAGE, hasScene, latestScene } from '../../shared/pipeline/stages'
import { countOf } from '../../shared/utils/count'
import { formatDay } from '../../shared/utils/day'
import type { GcpAccuracyReport, Job, QualityScorecard } from '../../types/api'
import { RunDetails } from '../jobs/RunDetails'
import { ofRun } from '../jobs/useRuns'
import { useRunPhotos, useScorecard } from './queries'
import { PlacedPhotos } from './RunPhotos'

const metres = (value: number | null | undefined) => (value == null ? null : `${value.toFixed(3)} m`)

function QualityReport({ card }: { card: QualityScorecard }) {
  const { quality, reprojection_error: error, coverage_gaps: gaps } = card
  return (
    <div className="fm-stack">
      <Numbers
        columns={2}
        of={{
          'Pixel accuracy (PSNR)': quality.psnr_final != null && `${quality.psnr_final.toFixed(2)} dB`,
          'Likeness (SSIM)': quality.ssim_final?.toFixed(4),
          'PSNR during training': quality.psnr_trend && `${quality.psnr_trend.start.toFixed(1)} to ${quality.psnr_trend.end.toFixed(1)} dB`,
          'Spread of the reprojection error': error.std_px != null && `${error.std_px.toFixed(3)} px`,
          'Coverage gaps by kind': gaps && Object.entries(gaps.by_level).map(([kind, cells]) => `${kind} ${cells}`).join(', '),
        }}
      />
      <a className="fm-button" data-variant="quiet" href={apiUrl(`/reconstruction/${card.reconstruction_id}/quality-scorecard`)} target="_blank" rel="noopener noreferrer">
        As a JSON file
      </a>
    </div>
  )
}

const EXAMPLE = '[\n  {"label":"GCP-1","x":0,"y":0,"z":0,"reconstructed_x":0,"reconstructed_y":0,"reconstructed_z":0}\n]'

function ControlPoints({ sessionId }: { sessionId: number }) {
  const [text, setText] = useState(EXAMPLE)
  const compare = useMutation({
    mutationFn: async () => {
      let points: unknown
      try {
        points = JSON.parse(text)
      } catch (error) {
        throw new Error(`This is not valid JSON: ${(error as Error).message}`, { cause: error })
      }
      return post<GcpAccuracyReport>(`/georeferencing/sessions/${sessionId}/accuracy-report`, { points })
    },
  })
  const report = compare.data
  return (
    <div className="fm-stack">
      <label>
        Control points as JSON
        <textarea value={text} rows={5} onChange={(e) => setText(e.target.value)} />
      </label>
      <p className="fm-muted">For each point its surveyed place and its place in the scene, in metres. The result says how far apart they are.</p>
      <Button variant="ghost" loading={compare.isPending} loadingLabel="Working…" onClick={() => compare.mutate()}>Work out the error</Button>
      {compare.error && <p role="alert" className="fm-error">{compare.error.message}</p>}
      {report && (
        <>
          <Numbers
            columns={2}
            of={{
              'Error in x': metres(report.rmse.x_m), 'Error in y': metres(report.rmse.y_m),
              'Error in z': metres(report.rmse.z_m), 'Error in space': metres(report.rmse['3d_m']),
            }}
          />
          <a
            className="fm-button" data-variant="quiet" download={`gcp_accuracy_${sessionId}.json`}
            href={`data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(report, null, 2))}`}
          >
            As a JSON file
          </a>
        </>
      )}
    </div>
  )
}

/** What a run made, or why it made nothing. */
function Result({ run, onStarted, onShow }: { run: Job; onStarted: (id: number) => void; onShow?: (section: HTMLElement | null) => void }) {
  const [part, setPart] = useState<'quality' | 'points' | null>(null)
  const complete = run.status === 'complete'
  const { data: card, isLoadingError } = useScorecard(run.id, complete)
  const photo = useRunPhotos(complete && !run.picture ? run.id : null).data?.[0]
  const sessions = run.source_session_ids?.length ?? 1
  const ended = run.completed_at ?? run.started_at
  const { frames_registered: placed, frames_used: used } = card?.frame_counts ?? { frames_registered: null, frames_used: 0 }
  const error = card?.reprojection_error.mean_px
  const toggle = (name: 'quality' | 'points', label: string) => (
    <Button variant="quiet" aria-expanded={part === name} onClick={() => setPart(part === name ? null : name)}>{label}</Button>
  )

  return (
    <section className="fm-stack" aria-label={runName(run)} ref={onShow}>
      <div className="fm-head">
        <h2>{runName(run)}</h2>
        <StatusBadge {...reconstructionStatusBadge(run.status, run.sessions_left_out)} />
      </div>
      {complete && <Picture src={run.picture ?? (photo === undefined ? null : `/images/${photo}/thumb`)} alt="" />}
      <p className="fm-muted">
        {[
          countOf(run.frames_used, 'photo') + (sessions > 1 ? ` from ${sessions} sessions` : ''),
          ended && formatDay(ended),
          run.started_at && run.completed_at && `took ${formatDuration(run.started_at, run.completed_at)}`,
        ].filter(Boolean).join(', ')}
      </p>
      {(run.status === 'failed' || run.status === 'cancelled') && <RunDetails entry={ofRun(run)} onStarted={onStarted} />}
      {complete && !hasScene(run) && <p>{ALIGNMENT_ONLY_MESSAGE}</p>}
      {isLoadingError && <ReadError what="the numbers of this run" />}
      {card && (
        <Numbers
          columns={2}
          of={{
            'Photos placed': placed != null && `${placed} of ${used}`,
            'Reprojection error': error != null && `${error.toFixed(1)} px`,
            Gaussians: card.density.gaussian_count?.toLocaleString(),
            'Coverage gaps': card.coverage_gaps && countOf(card.coverage_gaps.total_gaps, 'cell'),
          }}
        />
      )}
      {complete && <PlacedPhotos runId={run.id} />}
      {complete && (
        <div className="flex flex-wrap gap-2">
          {hasScene(run) && (
            <a className="fm-button" href={apiUrl(`/reconstruction/${run.id}/splat?lod=full`)} download={`splat_${run.id}.ply`}>
              <Icon name="download" />Download PLY
            </a>
          )}
          {toggle('quality', 'Quality report')}
          {toggle('points', 'Control points')}
        </div>
      )}
      {card && part === 'quality' && <QualityReport card={card} />}
      {part === 'points' && <ControlPoints sessionId={run.session_id} />}
    </section>
  )
}

const show = (section: HTMLElement | null) => section?.scrollIntoView?.({ block: 'nearest' })

/** The runs that are over: what one of them made, and the way to the others. */
export default function FinishedRuns({ runs, onStarted }: { runs: Job[]; onStarted: (id: number) => void }) {
  const [chosen, setChosen] = useState<number | null>(null)
  const run = runs.find(({ id }) => id === chosen) ?? latestScene(runs) ?? runs.find(({ status }) => status === 'complete') ?? runs[0]!
  return (
    <aside className="fm-about" aria-label="Finished runs">
      <Result key={run.id} run={run} onStarted={onStarted} onShow={chosen === null ? undefined : show} />
      {runs.length > 1 && (
        <section aria-label="All runs">
          <div className="fm-head"><h2>All runs</h2></div>
          {runs.map((other) => (
            <button key={other.id} type="button" className="fm-option fm-run-choice" aria-pressed={other.id === run.id} onClick={() => setChosen(other.id)}>
              <span>{runName(other)}</span>{' '}
              <StatusBadge {...reconstructionStatusBadge(other.status, other.sessions_left_out)} />
            </button>
          ))}
        </section>
      )}
    </aside>
  )
}
