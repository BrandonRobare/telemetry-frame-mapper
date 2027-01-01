import Check from '../../shared/components/Check'
import { percent } from '../../shared/utils/percent'
import type { QuickReport } from '../../types/api'

interface Props {
  report: QuickReport
  /** Share of the area that the photos cover, once it is known. */
  coverage?: number | null
  /** The day of the flight. */
  taken?: string
  /** Also say what to do about it. */
  advice?: boolean
  columns?: 3 | 6
}

/** What the check found on a session's photos. The finding that decided the result comes first. */
export default function PhotoCheck({ report, coverage, taken, advice = false, columns }: Props) {
  return (
    <Check
      title="Photo check"
      result={report.safe_to_reconstruct}
      findings={report.warnings}
      advice={advice && report.recommended_action}
      numbers={{
        GPS: percent(report.gps_completeness_pct),
        Overlap: percent(report.estimated_overlap_pct),
        Coverage: percent(coverage),
        Time: percent(report.timestamp_completeness_pct),
        Lighting: report.lighting_p10_p90_spread == null ? null : report.lighting_inconsistent ? 'Changes' : 'Stable',
        Blurry: `${report.blurry_frames} of ${report.total_frames}`,
        Taken: taken ?? null,
      }}
      columns={columns}
    />
  )
}
