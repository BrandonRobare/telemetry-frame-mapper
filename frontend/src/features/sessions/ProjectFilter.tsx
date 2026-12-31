import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, del, post } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import { Icon } from '../../shared/components/Icon'
import { type ProjectScope, useMapStore } from '../../shared/stores/mapStore'
import type { ListedSession, Project } from '../../types/api'
import { useProjects } from './useProjects'
import { inScope } from './useSessions'

function NewProject({ onCreated }: { onCreated: (id: number) => void }) {
  const queryClient = useQueryClient()
  const [name, setName] = useState<string | null>(null)
  const create = useMutation({
    mutationFn: (projectName: string) => post<Project>('/projects/', { name: projectName }),
    onSuccess: (project) => {
      void queryClient.invalidateQueries({ queryKey: ['projects'] })
      setName(null)
      onCreated(project.id)
    },
  })
  if (name === null) {
    return <Button variant="quiet" onClick={() => setName('')}><Icon name="plus" />New project</Button>
  }
  const cancel = () => { setName(null); create.reset() }
  return (
    <form
      className="flex flex-wrap items-center gap-1"
      onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate(name.trim()) }}
      onKeyDown={(e) => { if (e.key === 'Escape') cancel() }}
    >
      <input
        autoFocus
        value={name}
        onChange={(e) => { setName(e.target.value); create.reset() }}
        placeholder="Project name"
        aria-label="New project name"
        disabled={create.isPending}
      />
      <Button type="submit" variant="ghost" disabled={!name.trim()} loading={create.isPending}>Create</Button>
      <Button variant="quiet" onClick={cancel}>Cancel</Button>
      {create.error && (
        // The server refuses a name that is taken.
        <span role="alert" className="text-xs" style={{ color: 'var(--danger)' }}>
          {create.error.message || 'Could not create the project'}
        </span>
      )}
    </form>
  )
}

/** Which project's sessions are shown, with how many each has. */
export default function ProjectFilter({ sessions }: { sessions: ListedSession[] }) {
  const { data: projects = [] } = useProjects()
  const { selectedProjectId, selectedSessionId, setProject, setSession, setRequestedTab } = useMapStore()
  const [toDelete, setToDelete] = useState<Project | null>(null)
  const queryClient = useQueryClient()
  const scope = selectedProjectId ?? 'all'
  const chosen = projects.find((p) => p.id === scope)
  const count = (of: ProjectScope) => sessions.filter((s) => inScope(s, of)).length

  const choose = (next: ProjectScope) => {
    setProject(next)
    // The open session stays open where it is one of those shown.
    const open = sessions.find((s) => s.id === selectedSessionId)
    if (next !== 'all' && !(open && inScope(open, next))) setSession(null)
  }

  const remove = useMutation({
    mutationFn: (project: Project) => del(`/projects/${project.id}`),
    onSuccess: (_, deleted) => {
      void queryClient.invalidateQueries({ queryKey: ['projects'] })
      void queryClient.invalidateQueries({ queryKey: ['sessions'] })
      setProject(projects.find((project) => project.id !== deleted.id)?.id ?? null)
      setSession(null)
      setToDelete(null)
    },
  })
  const closeDelete = () => {
    setToDelete(null)
    remove.reset()
  }

  const option = (value: ProjectScope, name: string) => (
    <button key={value} type="button" className="fm-option" aria-pressed={scope === value} onClick={() => choose(value)}>
      {name} <span className="fm-number">{count(value)}</span>
    </button>
  )

  return (
    <div role="group" aria-label="Project" className="fm-filter">
      {option('all', 'All projects')}
      {projects.map((p) => option(p.id, p.name))}
      {(scope === 'none' || (projects.length > 0 && count('none') > 0)) && option('none', 'No project')}
      <NewProject onCreated={choose} />
      {chosen && <Button variant="quiet" onClick={() => setToDelete(chosen)}>Delete project</Button>}
      <ConfirmDialog
        open={toDelete !== null}
        title={`Delete ${toDelete?.name}?`}
        description={<>This deletes the project, all its sessions, and their small copies, photos uploaded through the browser, runs and exports. Folders imported in place are kept. Runs that are going on will be cancelled. This cannot be undone.
          {remove.error && (
            <div role="alert" className="mt-2" style={{ color: 'var(--danger)' }}>
              {remove.error.message || 'Could not delete the project'}
            </div>
          )}
          {remove.error instanceof ApiError
            && remove.error.blockingReferences.some((ref) => ref.type === 'comparison') && (
            <Button variant="quiet" className="mt-1" onClick={() => { closeDelete(); setRequestedTab('compare') }}>
              Open Compare
            </Button>
          )}
        </>}
        confirmLabel="Delete project"
        danger
        loading={remove.isPending}
        onCancel={closeDelete}
        onConfirm={() => { if (toDelete) remove.mutate(toDelete) }}
      />
    </div>
  )
}
