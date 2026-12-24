import { useSession } from '../../features/map/hooks/useSession'
import LogoMark from '../components/LogoMark'
import type { PipelineStatus } from '../pipeline/usePipelineStatus'
import { useMapStore } from '../stores/mapStore'
import { PLACES, SCREENS, screensIn, type Place, type ScreenId } from './screens'

interface Props {
  screen: ScreenId
  /** The session screen last open, which the return button goes back to. */
  sessionScreen: ScreenId
  status: PipelineStatus
  onSelect: (screen: ScreenId) => void
  onImport: () => void
}

const MAIN = (Object.keys(PLACES) as Place[]).filter((place) => !PLACES[place].session)

export function TopBar({ screen, sessionScreen, status, onSelect, onImport }: Props) {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const { data: session } = useSession(sessionId)
  const { place } = SCREENS[screen]

  return (
    <nav aria-label="Main" className="fm-top-nav flex flex-wrap items-stretch shrink-0 relative z-20">
      {/* Logo: a live pipeline hex meter; click to open Overview */}
      <button
        type="button"
        onClick={() => onSelect('overview')}
        className="fm-brand flex items-center gap-2 shrink-0 cursor-pointer bg-transparent border-none"
        title="Pipeline status, open Overview"
      >
        <LogoMark stageStates={sessionId !== null ? status.states : undefined} />
        <span className="fm-brand-text text-sm font-semibold whitespace-nowrap">Telemetry Frame Mapper</span>
      </button>

      <div className="fm-main-nav flex flex-wrap items-stretch">
        {MAIN.map((item) => (
          <button
            key={item}
            type="button"
            className="fm-nav-item"
            aria-current={place === item ? 'page' : undefined}
            onClick={() => onSelect(screensIn(item)[0]!)}
          >
            {PLACES[item].label}
          </button>
        ))}
      </div>

      <div className="fm-import-slot flex items-center gap-2">
        {!PLACES[place].session && (
          <button
            type="button"
            className="fm-return"
            title={session ? `Back to ${session.name}` : 'Back to the session'}
            onClick={() => onSelect(sessionScreen)}
          >
            <span aria-hidden="true">← </span>
            {/* The name a screen reader hears still holds the text on screen. */}
            {session ? <><span className="sr-only">Back to session </span>{session.name}</> : 'Back to session'}
          </button>
        )}
        <button
          type="button"
          onClick={onImport}
          className="fm-import-button text-sm cursor-pointer whitespace-nowrap bg-[var(--accent-strong)] hover:bg-[var(--accent-hover)]"
        >
          + Import
        </button>
      </div>
    </nav>
  )
}
