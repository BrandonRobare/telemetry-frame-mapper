import { Progress } from '../../shared/components/Progress'
import { RECONSTRUCTION_STEP_LABELS } from '../../shared/jobs/status'
import type { Job, TrainingMetricPoint } from '../../types/api'
import { useGeoTransform } from './queries'

export function RunningCard({ job }: { job: Job }) {
  const label = RECONSTRUCTION_STEP_LABELS[job.status] ?? job.step
  return (
    <div className="fm-box" style={{ padding: '10px 12px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 'var(--text-xs)', marginBottom: 6 }}>
        <span style={{ color: 'var(--text)', fontWeight: 600 }}>
          #{job.id} · {job.preset}
        </span>
        <span style={{ color: 'var(--accent-strong)' }}>{job.progress_pct.toFixed(0)}%</span>
      </div>
      <Progress label={`Run #${job.id} progress`} value={job.progress_pct} />
      <div style={{ marginTop: 5, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{label}</div>
    </div>
  )
}

export function GeoTransformPanel({ reconstructionId }: { reconstructionId: number }) {
  const { data: geo } = useGeoTransform(reconstructionId)
  if (!geo) return null
  return (
    <div
      className="fm-box"
      style={{ marginTop: 8, padding: '6px 8px', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}
    >
      <div style={{ fontWeight: 600, color: 'var(--text)', marginBottom: 3, fontSize: 'var(--text-xs)' }}>
        Geo-Transform
      </div>
      <div>UTM {geo.utm_zone}</div>
      <div>Scale {geo.scale.toExponential(3)}</div>
      <div>
        Origin {geo.utm_origin[0].toFixed(0)}E {geo.utm_origin[1].toFixed(0)}N
      </div>
    </div>
  )
}

export function TrainingMetricsPanel({ metrics }: { metrics: TrainingMetricPoint[] }) {
  const iters = metrics.map((m) => m.iter)
  const psnrVals = metrics.map((m) => m.psnr)
  const ssimVals = metrics.map((m) => m.ssim)

  function toPolyline(values: number[], color: string) {
    const minV = Math.min(...values)
    const maxV = Math.max(...values)
    const range = maxV - minV || 1
    const w = 72
    const h = 28
    const points = values.map((v, i) => {
      const x = iters.length === 1 ? w / 2 : (i / (iters.length - 1)) * w
      const y = h - ((v - minV) / range) * (h - 4) - 2
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    return (
      <polyline
        points={points.join(' ')}
        fill="none"
        stroke={color}
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    )
  }

  const finalPsnr = psnrVals[psnrVals.length - 1]
  const finalSsim = ssimVals[ssimVals.length - 1]
  if (finalPsnr === undefined || finalSsim === undefined) return null

  return (
    <div className="fm-box" style={{ marginTop: 8, padding: '6px 8px' }}>
      <div style={{ fontWeight: 600, color: 'var(--text)', marginBottom: 6, fontSize: 'var(--text-xs)' }}>
        Training Quality
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 2 }}>
            <span style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>PSNR</span>
            <span style={{ color: 'var(--text)', fontSize: 'var(--text-xs)', fontWeight: 600 }}>
              {finalPsnr.toFixed(1)} dB
            </span>
          </div>
          <svg viewBox="0 0 72 28" style={{ width: '100%', height: 28, display: 'block' }}>
            {toPolyline(psnrVals, 'var(--accent-strong)')}
          </svg>
          <div style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)', textAlign: 'center' }}>pixel accuracy</div>
        </div>
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 2 }}>
            <span style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>SSIM</span>
            <span style={{ color: 'var(--accent-strong)', fontSize: 'var(--text-xs)', fontWeight: 600 }}>
              {finalSsim.toFixed(2)}
            </span>
          </div>
          <svg viewBox="0 0 72 28" style={{ width: '100%', height: 28, display: 'block' }}>
            {toPolyline(ssimVals, 'var(--accent-strong)')}
          </svg>
          <div style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)', textAlign: 'center' }}>looks-like score</div>
        </div>
      </div>
    </div>
  )
}
