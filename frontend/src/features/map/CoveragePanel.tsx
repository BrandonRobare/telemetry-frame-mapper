import { useRunCoverage } from '../../shared/api/mutations'
import { Button } from '../../shared/components/Button'
import { useMapStore } from '../../shared/stores/mapStore'
import type { CoverageResult } from '../../types/api'
import type { TargetArea } from './hooks/useTargetAreas'

/** How much of an area the photos cover, and the check that finds out. */
export default function CoveragePanel({ sessionId, areas, area, onArea, result, outlined }: {
  sessionId: number
  areas: TargetArea[]
  area: TargetArea | undefined
  onArea: (id: number) => void
  /** Of the last check of this area. */
  result: CoverageResult | null
  /** Some photo has a footprint, which is what covers the ground. */
  outlined: boolean
}) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const run = useRunCoverage()
  if (!area) {
    return (
      <>
        <strong>Coverage: no area yet</strong>
        <div className="fm-line">
          Draw the area to cover in Plan first.
          <Button variant="quiet" onClick={() => setRequestedTab('plan')}>Open Plan</Button>
        </div>
      </>
    )
  }
  // 99.8% is not all of it.
  const percent = result && Math.min(Math.round(result.coverage_pct ?? 0), result.gap_geojson ? 99 : 100)
  return (
    <>
      <strong role="status">
        Coverage: {result ? `${percent}%, ${result.gap_geojson ? 'the gaps are yellow' : 'no gaps'}` : 'not checked yet'}
      </strong>
      <div className="fm-line">
        <label>
          Area{' '}
          <select value={area.id} onChange={(event) => onArea(Number(event.target.value))}>
            {areas.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        {outlined && (
          <Button
            variant="quiet" loading={run.isPending} loadingLabel="Checking…"
            onClick={() => run.mutate({ sessionId, targetAreaId: area.id })}
          >
            {result ? 'Run again' : 'Check coverage'}
          </Button>
        )}
      </div>
      {!outlined && <p>No photo has a footprint, so there is nothing to check yet.</p>}
    </>
  )
}
