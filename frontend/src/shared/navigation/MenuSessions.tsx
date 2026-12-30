import { useSessions } from '../../features/sessions/useSessions'
import { StatusBadge } from '../components/Badge'
import Button from '../components/Button'
import { Picture } from '../components/Picture'
import ReadError from '../components/ReadError'
import { CONDITIONS } from '../pipeline/stages'
import { useMapStore } from '../stores/mapStore'
import type { ScreenId } from './screens'

const closes = { popoverTarget: 'fm-menu', popoverTargetAction: 'hide' } as const

/** In the phone's menu: the project's sessions, to change from one to another by their pictures. */
export default function MenuSessions({ onSelect }: { onSelect: (screen: ScreenId) => void }) {
  const projectId = useMapStore((s) => s.selectedProjectId)
  const openId = useMapStore((s) => s.selectedSessionId)
  const setSession = useMapStore((s) => s.setSession)
  const { data: sessions, isLoadingError } = useSessions(projectId, { live: true })

  return (
    <section aria-label="Sessions" className="fm-menu-sessions">
      <div className="fm-head">
        <h2>Sessions</h2>
        <Button
          variant="quiet"
          aria-label="Search sessions"
          {...closes}
          onClick={() => {
            useMapStore.setState({ searching: true })
            onSelect('projects')
          }}
        >
          Search
        </Button>
      </div>
      {isLoadingError && <ReadError what="the sessions" />}
      <ul>
        {sessions?.map((session) => {
          const open = session.id === openId
          return (
            <li key={session.id}>
              <button
                type="button"
                aria-current={open ? 'true' : undefined}
                {...closes}
                onClick={() => {
                  setSession(session.id)
                  onSelect('overview')
                }}
              >
                <Picture src={session.picture} alt="" className={open ? 'fm-marked' : ''} />
                <strong>{session.name}</strong>
                {open ? <span className="fm-muted">Open now</span> : <StatusBadge {...CONDITIONS[session.state]} />}
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
