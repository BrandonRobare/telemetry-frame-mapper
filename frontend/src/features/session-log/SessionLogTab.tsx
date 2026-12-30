import EmptyState from '../../shared/components/EmptyState'
import ReadError from '../../shared/components/ReadError'
import BackLine from '../../shared/navigation/BackLine'
import { useMapStore } from '../../shared/stores/mapStore'
import { useSession } from '../map/hooks/useSession'
import SessionNotes from '../sessions/SessionNotes'
import DefectsSection from './DefectsSection'
import FlightEntriesSection from './FlightEntriesSection'
import WhatHappened from './WhatHappened'

/** What was noted about a session: its defects, batteries and notes, and what happened to it. */
export default function SessionLogTab() {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const { data: session, isLoadingError } = useSession(sessionId)
  const flight = session && session.source !== 'tesla'

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <BackLine to="overview" title="Log" />
      {sessionId === null ? (
        <EmptyState
          heading="h2"
          title="No session selected"
          description="Choose a session to see its defects, batteries and notes."
          actionLabel="Open Overview"
          onAction={() => setRequestedTab('overview')}
        />
      ) : isLoadingError ? <ReadError what="this session" /> : session && (
        <div className="fm-split" key={session.id}>
          <div className="fm-main">
            {flight ? <DefectsSection sessionId={session.id} /> : <WhatHappened session={session} />}
          </div>
          <aside className="fm-about" aria-label="Notes about this session">
            {flight && <FlightEntriesSection sessionId={session.id} />}
            <SessionNotes session={session} />
            {flight && <WhatHappened session={session} />}
          </aside>
        </div>
      )}
    </div>
  )
}
