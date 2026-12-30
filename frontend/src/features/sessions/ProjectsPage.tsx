import { useState } from 'react'
import { Button } from '../../shared/components/Button'
import { EmptyState } from '../../shared/components/EmptyState'
import { Icon } from '../../shared/components/Icon'
import ReadError from '../../shared/components/ReadError'
import { Skeleton } from '../../shared/components/Skeleton'
import { SOURCES } from '../../shared/navigation/screens'
import { useMapStore } from '../../shared/stores/mapStore'
import type { ListedSession } from '../../types/api'
import ProjectFilter from './ProjectFilter'
import SessionActions from './SessionActions'
import SessionCard from './SessionCard'
import { foundIn, useSessionSearch } from './sessionSearch'
import { collectTags, filterSessionsByTag } from './sessionTags'
import { projectName, useProjects } from './useProjects'
import { inScope, useSessions } from './useSessions'

const sourceOf = (session: ListedSession) => session.source ?? 'drone'

/** Grey cards in the size of the real ones. */
function Loading() {
  return (
    <div role="status" className="flex-1 overflow-hidden">
      <span className="sr-only">Loading the sessions</span>
      <ul className="fm-cards">
        {[1, 2, 3, 4, 5, 6].map((n) => (
          <li key={n} className="fm-card">
            <Skeleton height="auto" style={{ aspectRatio: '16 / 10' }} />
            <Skeleton width="50%" height={18} style={{ margin: '12px 0' }} />
            <Skeleton width="70%" />
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Every session as a large picture: what there is, what has come of it, and the way in. */
export default function ProjectsPage({ onImport }: { onImport: () => void }) {
  const { data: projects, isLoadingError: projectsFailed } = useProjects()
  const scope = useMapStore((s) => s.selectedProjectId)
  const openId = useMapStore((s) => s.selectedSessionId)
  const setProject = useMapStore((s) => s.setProject)
  const setSession = useMapStore((s) => s.setSession)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const { data: sessions, isLoadingError: sessionsFailed } = useSessions('all', { live: true })
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('')
  const [tagChosen, setTag] = useState('')
  /** null: not selecting. */
  const [ticked, setTicked] = useState<number[] | null>(null)
  const [changing, setChanging] = useState<ListedSession[] | null>(null)
  const { found, failed: searchFailed } = useSessionSearch(query)
  const searching = useMapStore((s) => s.searching)
  const focusIfWanted = (input: HTMLInputElement | null) => {
    if (!searching || !input) return
    input.focus()
    useMapStore.setState({ searching: false })
  }

  if (projectsFailed || sessionsFailed) return <ReadError what={projectsFailed ? 'the projects' : 'the sessions'} />
  if (!sessions) return <Loading />

  const allTags = collectTags(sessions)
  // A tag that is no longer on any session filters nothing.
  const tag = allTags.includes(tagChosen) ? tagChosen : null
  const matching = filterSessionsByTag(sessions, tag)
    .filter((s) => (!kind || sourceOf(s) === kind) && (!found || found.has(s.id)))
  const shown = matching.filter((s) => inScope(s, scope))
  // Ticks on sessions that are filtered away do not count: nobody sees them.
  const chosen = shown.filter((s) => ticked?.includes(s.id))
  const narrowed = !!(tag || kind || found)

  const open = (id: number) => {
    setSession(id)
    setRequestedTab('overview')
  }

  let empty = null
  if (!sessions.length) {
    empty = <EmptyState heading="h2" title="No sessions yet" description="Choose a folder with the photos of one flight to start." actionLabel="Import" onAction={onImport} />
  } else if (!shown.length && narrowed) {
    const others = matching.length === 1 ? '1 session in another project does.' : `${matching.length} sessions in other projects do.`
    const here = typeof scope === 'number' ? ` in ${projectName(projects, scope)}` : scope === 'none' ? ' without a project' : ''
    empty = (
      <EmptyState
        heading="h2"
        title={`No session${here} matches ${found ? `“${query.trim()}”` : 'these filters'}`}
        description={matching.length ? others : 'Try fewer words or other filters.'}
        actionLabel={matching.length ? 'Search all projects' : 'Show all sessions'}
        onAction={() => {
          if (matching.length) setProject('all')
          else { setQuery(''); setKind(''); setTag('') }
        }}
      />
    )
  } else if (!shown.length) {
    empty = scope === 'none'
      ? <EmptyState heading="h2" title="Every session is in a project" description="Choose a project above." />
      : <EmptyState heading="h2" title={`No sessions in ${projectName(projects, scope as number)} yet`} description="Import one, or move one here." actionLabel="Import" onAction={onImport} />
  }

  return (
    <div className="flex flex-col flex-1 min-w-0 overflow-y-auto">
      <h1 className="sr-only">Projects</h1>
      <div className="fm-toolbar">
        <ProjectFilter sessions={sessions} />
        {sessions.length > 0 && (
          <div className="fm-tools">
            <span className="fm-search">
              <Icon name="search" />
              <input ref={focusIfWanted} type="search" aria-label="Search sessions" placeholder="Search sessions" maxLength={100} value={query} onChange={(e) => setQuery(e.target.value)} />
            </span>
            {(kind || new Set(sessions.map(sourceOf)).size > 1) && (
              <select aria-label="Kind" value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="">All kinds</option>
                {Object.entries(SOURCES).map(([source, { badge }]) => <option key={source} value={source}>{badge}</option>)}
              </select>
            )}
            {allTags.length > 0 && (
              <select aria-label="Tag" value={tag ?? ''} onChange={(e) => setTag(e.target.value)}>
                <option value="">All tags</option>
                {allTags.map((t) => <option key={t} value={t}>#{t}</option>)}
              </select>
            )}
            <Button variant="quiet" onClick={() => setRequestedTab('compare')}>Compare</Button>
            <Button variant="quiet" aria-pressed={ticked !== null} onClick={() => setTicked(ticked ? null : [])}>Select</Button>
          </div>
        )}
      </div>

      {ticked && (
        <div className="fm-selection">
          <span role="status">{chosen.length ? `${chosen.length} selected` : 'Tick sessions'}</span>
          <Button variant="ghost" disabled={!chosen.length} onClick={() => setChanging(chosen)}>Change</Button>
          <Button variant="quiet" onClick={() => setTicked(chosen.length === shown.length ? [] : shown.map((s) => s.id))}>
            {chosen.length === shown.length ? 'Select none' : 'Select all'}
          </Button>
          <Button variant="quiet" onClick={() => setTicked(null)}>Done</Button>
        </div>
      )}
      {searchFailed && <ReadError what="the search results" />}
      {empty}
      {shown.length > 0 && (
        <ul className="fm-cards">
          {shown.map((s) => (
            <SessionCard
              key={s.id}
              session={s}
              open={s.id === openId}
              ticked={ticked && ticked.includes(s.id)}
              found={foundIn(s, found?.get(s.id) ?? [], query)}
              onOpen={() => open(s.id)}
              onTick={() => setTicked((ids) => ids && (ids.includes(s.id) ? ids.filter((id) => id !== s.id) : [...ids, s.id]))}
              onChange={() => setChanging([s])}
            />
          ))}
        </ul>
      )}
      {changing && (
        <SessionActions
          sessions={changing}
          onDone={(ids) => setTicked((before) => {
            const left = before?.filter((id) => !ids.includes(id))
            return left?.length ? left : null
          })}
          onClose={() => setChanging(null)}
        />
      )}
    </div>
  )
}
