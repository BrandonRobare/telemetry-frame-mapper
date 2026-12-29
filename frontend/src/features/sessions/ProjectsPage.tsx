import { useState } from 'react'
import { projectName, useProjects } from './useProjects'
import { Button } from '../../shared/components/Button'
import { Skeleton } from '../../shared/components/Skeleton'
import { useMapStore } from '../../shared/stores/mapStore'
import BulkSessionOperations from './BulkSessionOperations'
import ProjectPicker from './ProjectPicker'
import SessionSearch from './SessionSearch'
import { collectTags, filterSessionsByTag } from './sessionTags'
import { useSessions } from './useSessions'

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

function EmptyProject({ onImport }: { onImport: () => void }) {
  const { data: unassigned } = useSessions('none')
  const { setProject, setSession } = useMapStore()
  return (
    <>
      {!!unassigned?.length && (
        <Button variant="ghost" className="self-start" onClick={() => { setProject('none'); setSession(null) }}>
          View {unassigned.length} {unassigned.length === 1 ? 'session' : 'sessions'} without a project
        </Button>
      )}
      <Button onClick={onImport} className="self-start">Import a session</Button>
    </>
  )
}

/** Everything about the collection of sessions: project, search, tags, bulk edits and the list. */
export default function ProjectsPage({ onImport }: { onImport: () => void }) {
  const { data: projects } = useProjects()
  const projectId = useMapStore((s) => s.selectedProjectId)
  const selectedId = useMapStore((s) => s.selectedSessionId)
  const setProject = useMapStore((s) => s.setProject)
  const setSession = useMapStore((s) => s.setSession)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  // The frame counts change as an import runs, so a cached list is not good enough here.
  const { data: sessions, isLoading } = useSessions(projectId, 'always')
  const [tagFilter, setTagFilter] = useState<string | null>(null)

  const allTags = collectTags(sessions ?? [])
  // A stale filter (tag no longer on any session) shows everything.
  const activeTag = tagFilter !== null && allTags.includes(tagFilter) ? tagFilter : null
  const visible = filterSessionsByTag(sessions ?? [], activeTag)

  const open = (id: number) => {
    setSession(id)
    setRequestedTab('overview')
  }

  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      <h1 className="sr-only">Projects</h1>
      <div className="flex-1 overflow-y-auto" style={{ padding: 12 }}>
        <div className="fm-projects flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <ProjectPicker />
            <Button variant="ghost" onClick={() => setRequestedTab('compare')}>Compare</Button>
          </div>
          <div className="fm-session-search flex">
            <SessionSearch onSelect={(found) => {
              setProject(found.project_id ?? 'none')
              open(found.id)
            }} />
          </div>

          {isLoading && <Skeleton width={220} height={24} radius="var(--radius-sm)" />}
          {sessions?.length === 0 && <EmptyProject onImport={onImport} />}
          {!!sessions?.length && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <BulkSessionOperations sessions={visible} />
                {allTags.length > 0 && (
                  <select
                    value={activeTag ?? ''}
                    onChange={(e) => setTagFilter(e.target.value || null)}
                    title="Filter sessions by tag"
                    aria-label="Filter sessions by tag"
                  >
                    <option value="">All tags</option>
                    {allTags.map((tag) => <option key={tag} value={tag}>#{tag}</option>)}
                  </select>
                )}
              </div>
              <ul className="fm-session-list">
                {visible.map((s) => (
                  <li key={s.id}>
                    <button
                      type="button"
                      aria-current={s.id === selectedId ? 'true' : undefined}
                      onClick={() => open(s.id)}
                      className={`fm-option ${s.id === selectedId ? 'fm-marked' : ''}`}
                    >
                      <strong>{s.name}</strong>
                      <span>
                        {[
                          projectName(projects, s.project_id),
                          s.imported_at && day(s.imported_at),
                          s.source === 'tesla' ? 'Tesla Dashcam' : `${s.photo_count} frames`,
                          ...(s.tags ?? []).map((tag) => `#${tag}`),
                        ].filter(Boolean).join(' · ')}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
