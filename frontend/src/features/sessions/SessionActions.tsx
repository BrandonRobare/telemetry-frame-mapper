import { useEffect, useId, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { Field } from '../../shared/components/Field'
import { useToast } from '../../shared/hooks/useToast'
import { useMapStore } from '../../shared/stores/mapStore'
import type { BulkSessionOperation, BulkSessionResponse, ListedSession } from '../../types/api'
import { buildBulkRequest, deleteTitle, doneMessage, nameOf } from './bulkSession'
import { parseTagInput } from './sessionTags'
import { projectName, useProjects } from './useProjects'
import { inScope } from './useSessions'

interface Props {
  sessions: ListedSession[]
  /** These are done, so they need no tick any more. */
  onDone: (ids: number[]) => void
  onClose: () => void
}

/** What can be done with one session or with several at once. It closes when all are done, and
    stays with the ones that failed. */
export default function SessionActions({ sessions: chosen, onDone, onClose }: Props) {
  const qc = useQueryClient()
  const { addToast } = useToast()
  const { data: projects = [] } = useProjects()
  const { selectedProjectId: scope, selectedSessionId, setProject, setSession, setRequestedTab } = useMapStore()
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  const [sessions, setSessions] = useState(chosen)
  const [failures, setFailures] = useState<string[]>([])
  const [tagInput, setTagInput] = useState('')
  const [projectId, setProjectId] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [word, setWord] = useState('')

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal()
  }, [])
  const close = () => dialog.current?.close()

  /** Takes them off the lists before the selection moves on, or the next pick could be one of them. */
  function takeOff(done: number[], target: number | null) {
    for (const [key, list] of qc.getQueriesData<ListedSession[]>({ queryKey: ['sessions'] })) {
      qc.setQueryData(key, list?.flatMap((s) => {
        if (!done.includes(s.id)) return [s]
        const moved = { ...s, project_id: target }
        return target !== null && (typeof key[1] !== 'number' || key[1] === target) ? [moved] : []
      }))
    }
    if (target !== null && inScope({ project_id: target }, scope)) return
    // An emptied No project would look like an app without sessions. Follow a move, else use the default project.
    const emptied = scope === 'none' && done.length > 0
      && !qc.getQueryData<ListedSession[]>(['sessions', null])?.some((s) => s.project_id == null)
    if (emptied) setProject(target)
    const followed = emptied && target !== null
    if (!followed && selectedSessionId !== null && done.includes(selectedSessionId)) setSession(null)
  }

  const change = useMutation({
    mutationFn: (body: ReturnType<typeof buildBulkRequest>) => post<BulkSessionResponse>('/sessions/bulk', body),
    onSuccess: ({ operation, outcomes }, { project_id }) => {
      const done = outcomes.filter((o) => o.ok).map((o) => o.session_id)
      if (operation === 'delete') takeOff(done, null)
      else if (project_id !== undefined) takeOff(done, project_id)
      void qc.invalidateQueries({ queryKey: ['sessions'] })
      void qc.invalidateQueries({ queryKey: ['projects'] })
      for (const id of done) void qc.invalidateQueries({ queryKey: ['session', id], exact: true })
      onDone(done)

      const left = sessions.filter((s) => !done.includes(s.id))
      const message = done.length > 0 && doneMessage(
        operation, sessions.filter((s) => done.includes(s.id)), projectName(projects, project_id),
        outcomes.flatMap((o) => o.bundle_path ?? []),
      )
      if (!left.length) {
        if (message) addToast(message, 'success')
        close()
        return
      }
      setDeleting(false)
      setWord('')
      setSessions(left)
      setFailures([
        ...(message ? [`${message}. The rest could not be changed:`] : []),
        ...outcomes.filter((o) => !o.ok)
          .map((o) => `${left.find((s) => s.id === o.session_id)?.name ?? o.session_id}: ${o.error}`),
      ])
    },
  })
  const run = (operation: BulkSessionOperation, options?: Parameters<typeof buildBulkRequest>[2]) => {
    setFailures([])
    change.mutate(buildBulkRequest(operation, sessions.map((s) => s.id), options))
  }

  const tags = parseTagInput(tagInput)
  const only = sessions.length === 1 ? sessions[0]! : null
  const busy = change.isPending
  const problems = change.error ? [change.error.message || 'Could not reach the app'] : failures

  return (
    <dialog
      ref={dialog}
      aria-labelledby={title}
      role={deleting ? 'alertdialog' : undefined}
      className="fm-window fm-actions"
      onCancel={(e) => { if (busy) e.preventDefault() }}
      onClose={onClose}
    >
      <h2 id={title}>{deleting ? deleteTitle(sessions) : nameOf(sessions)}</h2>
      {!only && (
        <ul>
          {sessions.map((s) => <li key={s.id}>{s.name} ({projectName(projects, s.project_id)})</li>)}
        </ul>
      )}
      {problems.length > 0 && (
        <div role="alert" style={{ color: 'var(--danger)' }}>
          {problems.map((problem) => <p key={problem}>{problem}</p>)}
          {problems.some((problem) => problem.includes('Projects, Compare')) && (
            <Button variant="ghost" onClick={() => { close(); setRequestedTab('compare') }}>Open Compare</Button>
          )}
        </div>
      )}

      {deleting ? (
        <form onSubmit={(e) => { e.preventDefault(); if (word === 'DELETE') run('delete', { confirm: word }) }}>
          <p>
            {only ? 'Its' : 'Their'} runs, scenes and exports go too, and so do photos uploaded through the browser.
            Folders imported in place are kept. This cannot be undone.
          </p>
          <Field label="Type DELETE to go on">
            {(control) => <input {...control} autoFocus autoComplete="off" value={word} onChange={(e) => setWord(e.target.value)} />}
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
            <Button type="submit" variant="danger" disabled={word !== 'DELETE'} loading={busy} loadingLabel="Deleting…">
              {only ? 'Delete session' : `Delete ${sessions.length} sessions`}
            </Button>
          </div>
        </form>
      ) : (
        <fieldset disabled={busy}>
          <form onSubmit={(e) => { e.preventDefault(); if (tags.length) run('add_tags', { tags }) }}>
            <Field label="Tags, separated by commas" hint={only?.tags?.length ? `Now ${only.tags.map((tag) => `#${tag}`).join(' ')}` : undefined}>
              {(control) => (
                <span className="flex gap-2">
                  <input {...control} className="flex-1 min-w-0" value={tagInput} onChange={(e) => setTagInput(e.target.value)} />
                  <Button type="submit" variant="ghost" disabled={!tags.length}>Add</Button>
                  <Button variant="ghost" disabled={!tags.length} onClick={() => run('replace_tags', { tags })}>Replace</Button>
                </span>
              )}
            </Field>
          </form>
          {projects.length > 0 && (
            <Field label="Project">
              {(control) => (
                <span className="flex gap-2">
                  <select {...control} className="flex-1 min-w-0" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                    <option value="">Move to project…</option>
                    {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
                  </select>
                  <Button variant="ghost" disabled={!projectId} onClick={() => run('assign_project', { projectId: Number(projectId) })}>Move</Button>
                </span>
              )}
            </Field>
          )}
          <div className="flex flex-wrap gap-2">
            {/* A drive cannot be saved this way. */}
            {sessions.some((s) => s.source !== 'tesla') && (
              <Button variant="ghost" onClick={() => run('archive')}>{only ? 'Save to a zip file' : 'Save to zip files'}</Button>
            )}
            <Button variant="danger" onClick={() => { setFailures([]); change.reset(); setDeleting(true) }}>Delete</Button>
            <Button variant="quiet" className="ml-auto" onClick={close}>Close</Button>
          </div>
          <p role="status">{busy && 'Working…'}</p>
        </fieldset>
      )}
    </dialog>
  )
}
