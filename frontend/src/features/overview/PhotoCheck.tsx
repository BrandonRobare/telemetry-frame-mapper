import { StatusBadge } from '../../shared/components/Badge'
import { checkBadge } from '../../shared/jobs/status'
import type { QuickReport } from '../../types/api'

interface Props {
  report: QuickReport
  /** Share of the area that the photos cover, once it is known. */
  coverage?: number | null
  /** Also say what to do about it. */
  advice?: boolean
}

const percent = (value: number | null | undefined) => (value == null ? null : `${value.toFixed(0)}%`)

/** What the check found on a session's photos. The finding that decided the result comes first. */
export default function PhotoCheck({ report, coverage, advice = false }: Props) {
  const numbers = {
    GPS: percent(report.gps_completeness_pct),
    Overlap: percent(report.estimated_overlap_pct),
    Coverage: percent(coverage),
    Time: percent(report.timestamp_completeness_pct),
    Lighting: report.lighting_p10_p90_spread == null ? null : report.lighting_inconsistent ? 'Changes' : 'Stable',
    Blurry: `${report.blurry_frames} of ${report.total_frames}`,
  }
  return (
    <section aria-label="Photo check">
      <div className="fm-head">
        <h2>Photo check</h2>
        <StatusBadge {...checkBadge(report.safe_to_reconstruct)} />
      </div>
      {report.warnings.length > 0 && <ul className="fm-findings">{report.warnings.map((text) => <li key={text}>{text}</li>)}</ul>}
      {advice && <p>{report.recommended_action}</p>}
      <dl className="fm-numbers">
        {Object.entries(numbers).map(([name, value]) => value && <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}
      </dl>
    </section>
  )
}
