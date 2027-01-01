import { useRef, useState, useSyncExternalStore } from 'react'
import { useSessions } from '../../features/sessions/useSessions'
import Button from '../components/Button'
import { Icon, type IconName } from '../components/Icon'
import type { PipelineStatus } from '../pipeline/usePipelineStatus'
import { useMapStore } from '../stores/mapStore'
import MenuSessions from './MenuSessions'
import { PLACES, SCREENS, nextStepOn, openingScreen, placeLabel, screensIn, type Place, type ScreenId } from './screens'

interface Props {
  screen: ScreenId
  status: PipelineStatus
  /** The session last open is still being looked for. */
  findingSession?: boolean
  /** Nothing was ever imported, so there is no session to go to. */
  empty?: boolean
  onSelect: (screen: ScreenId) => void
  onImport: () => void
}

const placesOf = (session: boolean) => (Object.keys(PLACES) as Place[]).filter((place) => PLACES[place].session === session)
const SESSION_PLACES = placesOf(true)
const APP_PLACES = placesOf(false)

const ICONS: Record<Place, IconName> = {
  overview: 'home', frames: 'grid', reconstruct: 'volume', view: 'globe', export: 'download',
  projects: 'folder', plan: 'area', activity: 'clock', settings: 'sliders',
}

/* Screens with a strong button of their own. */
const OUTLINED: ScreenId[] = ['reconstruct', 'export', 'plan', 'checklist', 'settings', 'storage', 'compare']

// The same width at which index.css moves the places to the bottom.
const phone = globalThis.matchMedia?.('(max-width: 820px)')
function usePhone() {
  return useSyncExternalStore((changed) => {
    phone?.addEventListener('change', changed)
    return () => phone?.removeEventListener('change', changed)
  }, () => phone?.matches ?? false)
}

// Where the app's places fit in the bar, a menu left open would lie on top of it.
globalThis.matchMedia?.('(max-width: 1240px)').addEventListener('change', ({ matches }) => {
  if (!matches) document.getElementById('fm-menu')?.hidePopover()
})

/** The one bar: the session, its five places, the app's places and the next step. */
export function TopBar({ screen, status, findingSession = false, empty = false, onSelect, onImport }: Props) {
  const projectId = useMapStore((s) => s.selectedProjectId)
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const setSession = useMapStore((s) => s.setSession)
  const { data: sessions = [] } = useSessions(projectId)
  const { source, session, condition } = status
  const short = usePhone()
  const menu = useRef<HTMLButtonElement>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const next = findingSession || empty ? null : nextStepOn(sessionId === null ? 'overview' : screen, status)
  // Without a session its places are empty and have no strong button.
  const outlined = OUTLINED.includes(screen) && (sessionId !== null || !PLACES[SCREENS[screen].place].session)

  const link = (place: Place, label: string, open: ScreenId) => (
    <button
      key={place}
      type="button"
      className="fm-nav-item"
      aria-current={SCREENS[screen].place === place ? 'page' : undefined}
      onClick={() => onSelect(open)}
      // Closes the menu that holds the app's places in a narrow window.
      {...(!PLACES[place].session && { popoverTarget: 'fm-menu', popoverTargetAction: 'hide' as const })}
    >
      <Icon name={ICONS[place]} />
      {label}
    </button>
  )

  return (
    <header className="fm-bar">
      <div className="fm-session">
        <select
          aria-label="Session"
          aria-describedby="fm-session-condition"
          title={session?.name}
          value={sessionId ?? ''}
          onChange={(e) => setSession(Number(e.target.value))}
        >
          {sessionId === null && <option value="">{findingSession ? 'Loading…' : empty ? 'No session yet' : 'No session selected'}</option>}
          {/* The list can be on its way, or belong to another project. */}
          {sessionId !== null && !sessions.some((s) => s.id === sessionId) && (
            <option value={sessionId}>{session?.name ?? 'Loading…'}</option>
          )}
          {sessions.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <Icon name="down" size={16} />
        <p id="fm-session-condition" data-testid="session-condition" data-failed={status.failed || undefined}>
          {findingSession ? '' : empty ? 'Import one to begin' : condition}
        </p>
      </div>

      {!empty && (
        <nav aria-label="Session" className="fm-places">
          {SESSION_PLACES.map((place) => link(place, placeLabel(place, source), openingScreen(place, status)))}
        </nav>
      )}

      <button ref={menu} type="button" className="fm-nav-item fm-menu-button" aria-label="Menu" popoverTarget="fm-menu">
        <Icon name="menu" />
        <span>Menu</span>
      </button>
      <nav id="fm-menu" popover="auto" aria-label="Main" className="fm-app-places" onToggle={(e) => setMenuOpen(e.newState === 'open')}>
        {short && (
          <div className="fm-menu-head">
            <h2>Menu</h2>
            <Button variant="quiet" className="fm-square" aria-label="Close the menu" popoverTarget="fm-menu" popoverTargetAction="hide">
              <Icon name="close" />
            </Button>
          </div>
        )}
        {APP_PLACES.map((place) => link(place, PLACES[place].label, screensIn(place)[0]!))}
        <button
          type="button"
          className="fm-nav-item fm-import"
          onClick={() => {
            // The import window gives focus back to where it was, and this button hides with the menu.
            menu.current?.focus()
            onImport()
          }}
          popoverTarget="fm-menu"
          popoverTargetAction="hide"
        >
          <Icon name="plus" />
          Import
        </button>
        {short && menuOpen && <MenuSessions onSelect={onSelect} />}
      </nav>

      {next && (
        <Button
          className="fm-next"
          variant={outlined ? 'ghost' : 'primary'}
          onClick={() => (status.stage === 'import' && !status.importing ? onImport() : onSelect(next.tab))}
        >
          {short ? next.short : <>{next.label}<Icon name="arrow" /></>}
        </Button>
      )}
    </header>
  )
}
