import Button from '../../shared/components/Button'
import { placeLabel } from '../../shared/navigation/screens'
import { SessionStateLine } from '../../shared/pipeline/SessionStateLine'
import type { PipelineStatus } from '../../shared/pipeline/usePipelineStatus'
import { useMapStore } from '../../shared/stores/mapStore'

function describe({ result, state, session, source }: PipelineStatus) {
  if (result === 'scene') return { title: '3D scene', open: 'Open 3D scene', tab: 'splat' }
  if (result === 'map') return { title: 'Map', open: 'Open map', tab: 'map' }
  if (result === 'frames' && source === 'tesla') return { title: 'Inspected clips', open: 'Open clips', tab: 'review' }
  if (result === 'frames') {
    const noun = placeLabel('frames', source).toLowerCase()
    const count = session?.photo_count ?? 0
    return { title: `${count} ${count === 1 ? 'frame' : 'frames'}`, open: `Open ${noun}`, tab: 'review' }
  }
  return { title: state === 'unknown' ? 'Waiting for session data' : 'Nothing yet' }
}

/** What the session has to show so far, what it is doing, and what comes next. */
export default function BestResultCard({ status }: { status: PipelineStatus }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const { title, open, tab } = describe(status)
  // A tool's log can run to pages and ends with the cause; Activity has all of it.
  const error = status.failed ? status.latest?.error_msg?.trim().split('\n').at(-1) : null

  return (
    <section
      aria-label="Best result"
      style={{ padding: '18px 22px', background: 'var(--surface)', border: '1px solid var(--border-strong)' }}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-xs" style={{ color: 'var(--text-muted)' }}>Best result so far</div>
          <div style={{ fontFamily: 'var(--font-display)', fontWeight: 600, fontSize: 22, color: 'var(--text)' }}>
            {title}
          </div>
        </div>
        {tab && <Button onClick={() => setRequestedTab(tab)}>{open}</Button>}
      </div>
      <p className="mt-2" style={{ fontSize: 13, color: 'var(--text-muted)', margin: '8px 0 0' }}>
        <SessionStateLine status={status} />
      </p>
      {error && (
        <p className="text-xs" style={{ color: 'var(--danger)', margin: '4px 0 0', overflowWrap: 'anywhere' }}>{error}</p>
      )}
    </section>
  )
}
