import { useId } from 'react'
import { Button } from '../../shared/components/Button'
import { Field } from '../../shared/components/Field'
import ReadError from '../../shared/components/ReadError'
import { useSourceOf } from '../../shared/pipeline/useSessionSource'
import { useMapStore } from '../../shared/stores/mapStore'
import { coveredPercent, useCoverageResult } from '../map/hooks/useCoverageResult'
import { useSession } from '../map/hooks/useSession'

interface Props {
  disabled: boolean
  pending: boolean
  onRefly: (checkId: number) => void
}

/** A plan over the gaps that the newest coverage check of the session in the bar has found. */
export default function ReflyPanel({ disabled, pending, onRefly }: Props) {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const source = useSourceOf(sessionId)
  const { data: session } = useSession(sessionId)
  const { data: check, isLoadingError } = useCoverageResult(sessionId)
  const noteId = useId()

  const gaps = !!check?.gap_geojson
  const name = session?.name ?? 'This session'
  const note = sessionId === null ? 'No session selected. Choose a flight at the top.'
    : source === 'tesla' ? 'A drive has no coverage check. Choose a flight at the top.'
      : check === undefined ? 'Loading…'
        : check === null ? `${name}: not checked yet. Press “Check coverage” on the map in View.`
          : gaps ? `${name}: ${coveredPercent(check)}% covered`
            : `${name}: ${coveredPercent(check)}% covered, no gaps to fly. For another area, choose it on the map in View and press “Check coverage”.`

  return (
    <section className="fm-stack">
      <h2>Fly the gaps again</h2>
      {isLoadingError ? <ReadError what="the coverage check" /> : (
        <Field label="Newest coverage check">
          <div className="flex items-center gap-2">
            <span id={noteId} className="min-w-0 flex-1 wrap-anywhere">{note}</span>
            <Button
              variant="ghost" aria-describedby={noteId}
              disabled={!gaps || disabled} loading={pending} loadingLabel="Generating…"
              onClick={() => check && onRefly(check.id)}
            >
              Re-fly
            </Button>
          </div>
          {check !== undefined && !gaps && (
            <Button variant="quiet" className="-ml-3 self-start" onClick={() => setRequestedTab('map')}>Open Map</Button>
          )}
        </Field>
      )}
    </section>
  )
}
