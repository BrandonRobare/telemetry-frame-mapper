import { Progress } from '../../shared/components/Progress'
import { Button } from '../../shared/components/Button'
import { RECONSTRUCTION_STEP_LABELS, runName } from '../../shared/jobs/status'
import { countOf } from '../../shared/utils/count'
import type { Job, Reconstruction, TrainingMetricPoint } from '../../types/api'
import type { SceneFile } from './sceneFile'

/** How much of the scene the view holds, and the way to all of it. */
export function FileLine({ file }: { file: SceneFile }) {
  if (!file.text) return null
  const loading = file.percent !== null
  return (
    <div className="fm-line">
      <span role="status">{file.text}</span>
      {loading && <Progress label="Loading the full scene" value={file.percent ?? undefined} />}
      {/* One button for both, so that it keeps the focus. A double-click does not cancel what it began. */}
      {(loading || file.size) && (
        <Button variant="quiet" onClick={(event) => { if (!loading) file.load(); else if (event.detail < 2) file.cancel() }}>
          {loading ? 'Cancel' : `Load all, ${file.size}`}
        </Button>
      )}
      {file.failed && <p role="alert">The full scene could not be loaded. The preview is still here.</p>}
    </div>
  )
}

/** The runs of this session, and what came out of the one that is shown. */
export default function RunPanel({ running, completed, activeId, details, onChoose }: {
  running: Job[]
  completed: Job[]
  activeId: number | null
  details: Reconstruction | undefined
  onChoose: (id: number) => void
}) {
  return (
    <>
      {running.map((job) => (
        <div key={job.id} className="fm-box fm-run-choice">
          <span>{runName(job)}</span>
          <span className="fm-number">{job.progress_pct.toFixed(0)}%</span>
          <Progress label={`Progress of ${runName(job)}`} value={job.progress_pct} />
          <p>{RECONSTRUCTION_STEP_LABELS[job.status] ?? job.step}</p>
        </div>
      ))}
      {completed.map((job) => (
        <button
          key={job.id} type="button" className="fm-option fm-run-choice"
          aria-pressed={activeId === job.id} onClick={() => onChoose(job.id)}
        >
          <span>{runName(job)}</span>
          <span>{countOf(job.frames_used, 'photo')}</span>
        </button>
      ))}
      {details?.frames_registered != null && (
        <p>{details.frames_registered} of {countOf(details.frames_used, 'photo')} placed in the scene</p>
      )}
      {details?.training_metrics && <Quality metrics={details.training_metrics} />}
    </>
  )
}

function Quality({ metrics }: { metrics: TrainingMetricPoint[] }) {
  const last = metrics.at(-1)
  if (!last) return null
  const chart = (values: number[]) => {
    const low = Math.min(...values)
    const range = Math.max(...values) - low || 1
    const points = values.map((value, i) => {
      const x = values.length === 1 ? 36 : (i / (values.length - 1)) * 72
      return `${x.toFixed(1)},${(26 - ((value - low) / range) * 24).toFixed(1)}`
    })
    return (
      <svg viewBox="0 0 72 28" aria-hidden="true" style={{ width: '100%', height: 28, display: 'block' }}>
        <polyline points={points.join(' ')} fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  return (
    <div className="fm-quality">
      <h3>Training quality</h3>
      <div>
        <p>Pixel accuracy (PSNR): {last.psnr.toFixed(1)} dB</p>
        {chart(metrics.map((m) => m.psnr))}
      </div>
      <div>
        <p>Likeness (SSIM): {last.ssim.toFixed(2)}</p>
        {chart(metrics.map((m) => m.ssim))}
      </div>
    </div>
  )
}
