import type { QuickReport } from '../../types/api'
import { Caution, StatusBadge } from '../../shared/components/Badge'
import { checkBadge } from '../../shared/jobs/status'

interface Props {
  report: QuickReport
  compact?: boolean
  /** Replaces the report's own recommendation. */
  nextStep?: string
  /** false for a source without footprints, where there is no overlap to estimate. */
  overlap?: boolean
}

export default function RapidQACard({ report, compact = false, nextStep, overlap = true }: Props) {
  const covStr =
    report.estimated_overlap_pct != null
      ? `${report.estimated_overlap_pct.toFixed(0)}%`
      : '—'

  return (
    <div
      className="fm-rapid-qa-card rounded"
      style={{
        background: 'var(--surface)',
        border: '1px solid var(--border)',
        padding: compact ? '10px 14px' : '14px 18px',
        borderRadius: 'var(--radius-md)',
      }}
    >
      <div
        className="flex items-baseline justify-between gap-3"
        style={{ marginBottom: compact ? 8 : 12 }}
      >
        <div style={{ fontFamily: 'var(--font-display)', fontWeight: 600, fontSize: 13, color: 'var(--text)' }}>
          Post-landing QA
        </div>
        <StatusBadge {...checkBadge(report.safe_to_reconstruct)} />
      </div>

      {/* Metrics row */}
      <div
        className="flex gap-3 flex-wrap"
        style={{ marginBottom: compact ? 6 : 10 }}
      >
        <Metric label="Frames" value={report.total_frames} />
        <Metric label="Usable" value={report.usable_frames} />
        <Metric label="GPS" value={`${report.gps_completeness_pct.toFixed(0)}%`} />
        <Metric label="Time" value={`${report.timestamp_completeness_pct.toFixed(0)}%`} />
        <Metric label="Blur" value={`${report.blur_pct.toFixed(0)}%`} />
        <Metric label="Exposure" value={`${report.exposure_issue_pct.toFixed(0)}%`} />
        {report.lighting_p10_p90_spread != null && (
          <Metric
            label="Lighting"
            value={report.lighting_inconsistent ? 'Variable' : 'Stable'}
            caution={report.lighting_inconsistent}
          />
        )}
        {overlap && <Metric label="Overlap" value={covStr} />}
      </div>

      {/* Actionable warnings */}
      {report.warnings.length > 0 && (
        <div style={{ marginTop: compact ? 4 : 8 }}>
          {report.warnings.slice(0, compact ? 2 : undefined).map((w: string, i: number) => (
            <Caution key={i} className="text-xs" style={{ padding: '2px 0' }}>{w}</Caution>
          ))}
          {compact && report.warnings.length > 2 && (
            <div
              className="text-xs"
              style={{ color: 'var(--text-faint)', marginTop: 2 }}
            >
              +{report.warnings.length - 2} more
            </div>
          )}
        </div>
      )}

      {(nextStep ?? report.recommended_action) && !compact && (
        <div
          className="text-xs"
          style={{
            marginTop: 8,
            padding: '6px 10px',
            background: 'var(--surface-2)',
            borderRadius: 'var(--radius-sm)',
            color: 'var(--text)',
            border: '1px solid var(--border)',
            lineHeight: 1.45,
          }}
        >
          <span style={{ fontWeight: 600, color: 'var(--accent-strong)' }}>
            Recommended:{' '}
          </span>
          {nextStep ?? report.recommended_action}
        </div>
      )}
    </div>
  )
}

function Metric({
  label,
  value,
  caution = false,
}: {
  label: string
  value: string | number
  caution?: boolean
}) {
  return (
    <div
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        border: '1px solid var(--border)',
        borderRadius: 'var(--radius-sm)',
        padding: '3px 8px',
        background: 'var(--surface-2)',
        minWidth: 52,
        textAlign: 'center',
      }}
    >
      <div className="text-xs" style={{ fontSize: 10, color: 'var(--text-muted)', fontFamily: 'var(--font-display)' }}>
        {label}
      </div>
      <div
        style={{
          color: 'var(--text)',
          fontFamily: 'var(--font-mono)',
          fontSize: 13,
          fontWeight: 600,
          lineHeight: '18px',
        }}
      >
        {caution ? <StatusBadge kind="caution" label={String(value)} /> : value}
      </div>
    </div>
  )
}
