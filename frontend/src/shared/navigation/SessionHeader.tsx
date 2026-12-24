import { useSessions } from '../../features/sessions/useSessions'
import Button from '../components/Button'
import { SessionStateLine } from '../pipeline/SessionStateLine'
import type { PipelineStatus } from '../pipeline/usePipelineStatus'
import { useMapStore } from '../stores/mapStore'
import { PLACES, SCREENS, SOURCES, placeLabel, type Place, type ScreenId } from './screens'
import { useViewScreen } from './useViewScreen'

interface Props {
  screen: ScreenId
  status: PipelineStatus
  onSelect: (screen: ScreenId) => void
  onImport: () => void
}

const SECTIONS = (Object.keys(PLACES) as Place[]).filter((place) => PLACES[place].session)

/** The selected session above its five sections: which one, its state, and what to do next. */
export function SessionHeader({ screen, status, onSelect, onImport }: Props) {
  const projectId = useMapStore((s) => s.selectedProjectId)
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const setSession = useMapStore((s) => s.setSession)
  const { data: sessions = [] } = useSessions(projectId)
  const { nextAction, state, source } = status
  const firstScreen = useViewScreen(sessionId, status)

  return (
    <div className="shrink-0" style={{ background: 'var(--surface)', borderBottom: '1px solid var(--border)' }}>
      <div className="fm-session-header flex flex-wrap items-center">
        <select
          aria-label="Session"
          title="Select active session"
          className="fm-control fm-session-select"
          value={sessionId ?? ''}
          onChange={(e) => setSession(Number(e.target.value))}
        >
          {sessionId === null && <option value="">No session selected</option>}
          {sessions.map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </select>
        {sessionId !== null && <span className="fm-source-badge">{SOURCES[source].badge}</span>}
        <p className="fm-session-status">
          <SessionStateLine status={status} />
        </p>
        {/* On the screen the step belongs to, that screen has the control for it. */}
        {(sessionId === null || nextAction.tab !== screen) && (
          <Button
            size="sm"
            disabled={state === 'unknown'}
            // With no session the step is the import itself, not a screen to open.
            onClick={() => (sessionId === null ? onImport() : onSelect(nextAction.tab as ScreenId))}
          >
            {nextAction.label}
          </Button>
        )}
      </div>
      <nav aria-label="Session" className="fm-section-nav flex flex-wrap">
        {SECTIONS.map((place) => (
          <button
            key={place}
            type="button"
            className="fm-nav-item"
            aria-current={SCREENS[screen].place === place ? 'page' : undefined}
            onClick={() => onSelect(firstScreen(place))}
          >
            {placeLabel(place, source)}
          </button>
        ))}
      </nav>
    </div>
  )
}
