import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { useToast } from '../../shared/hooks/useToast'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import { projectIdForApi, useMapStore } from '../../shared/stores/mapStore'
import type { BulkSessionOperation, BulkSessionResponse, Session } from '../../types/api'
import { buildBulkRequest, canDelete, summarizeBulkResults } from './bulkSession'
import { parseTagInput } from './sessionTags'
import { projectName, useProjects } from './useProjects'

interface Props {
  sessions: Session[]
}

const controlStyle: React.CSSProperties = {
  background: 'var(--surface-2)',
  border: '1px solid var(--border)',
  borderRadius: 'var(--radius-sm)',
  color: 'var(--text)',
  fontSize: 'var(--text-xs)',
  padding: '3px 6px',
}

function deleteTitle(sessions: Session[]) {
  const assigned = sessions.flatMap((s) => s.project_id == null ? [] : [s.project_id])
  const unassigned = sessions.length - assigned.length
  const count = new Set(assigned).size
  const projects = `${count} project${count === 1 ? '' : 's'}`
  const question = `Delete ${sessions.length} session${sessions.length === 1 ? '' : 's'}`
  if (!assigned.length) return `${question} without a project?`
  if (!unassigned) return `${question} from ${projects}?`
  return `${question} (${assigned.length} from ${projects}, ${unassigned} without a project)?`
}

export default function BulkSessionOperations({ sessions }: Props) {
  const qc = useQueryClient()
  const { addToast } = useToast()
  const { data: projects } = useProjects()
  const { selectedProjectId, selectedSessionId, setProject, setSession, setRequestedTab } = useMapStore()
  const [selectedIds, setSelectedIds] = useState<number[]>([])
  const [projectId, setProjectId] = useState('')
  const [tagInput, setTagInput] = useState('')
  const [deleteConfirm, setDeleteConfirm] = useState('')
  const [toDelete, setToDelete] = useState<Session[]>([])
  const [result, setResult] = useState<BulkSessionResponse | null>(null)
  const visibleIds = sessions.map((session) => session.id)
  const selectedVisibleIds = selectedIds.filter((id) => visibleIds.includes(id))

  const mutation = useMutation({
    mutationFn: (body: ReturnType<typeof buildBulkRequest>) =>
      post<BulkSessionResponse>('/sessions/bulk', body),
    onSuccess: (data, body) => {
      setResult(data)
      const project = projectIdForApi(selectedProjectId)
      const left = data.operation === 'delete'
        || (data.operation === 'assign_project' && (selectedProjectId === 'none'
          || (project !== null && body.project_id !== project)))
      if (left) {
        const gone = data.outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.session_id)
        // Taken off the list before the selection is cleared, or the next pick could be one of them.
        qc.setQueryData<Session[]>(['sessions', project], (list) => {
          if (selectedProjectId === 'none' && body.project_id !== undefined) {
            // No project shares its cache with All projects. A move keeps the session in All.
            return list?.map((s) => gone.includes(s.id) ? { ...s, project_id: body.project_id } : s)
          }
          return list?.filter((s) => !gone.includes(s.id))
        })
        // An emptied No project would look like an app without sessions. Follow a move, else use the default project.
        const emptied = selectedProjectId === 'none' && gone.length > 0
          && !qc.getQueryData<Session[]>(['sessions', project])?.some((s) => s.project_id == null)
        if (emptied) setProject(body.project_id ?? null)
        const followed = emptied && body.project_id !== undefined
        if (!followed && selectedSessionId !== null && gone.includes(selectedSessionId)) setSession(null)
      }
      setSelectedIds((ids) => ids.filter((id) => !data.outcomes.some(
        (outcome) => outcome.session_id === id && outcome.ok,
      )))
      void qc.invalidateQueries({ queryKey: ['sessions'] })
      void qc.invalidateQueries({ queryKey: ['projects'] })
    },
    onError: (err: Error) => addToast(err.message || 'Bulk operation failed', 'error'),
  })

  function toggle(sessionId: number) {
    setSelectedIds((ids) => ids.includes(sessionId)
      ? ids.filter((id) => id !== sessionId)
      : [...ids, sessionId])
  }

  function selectAll() {
    setSelectedIds(selectedVisibleIds.length === visibleIds.length ? [] : visibleIds)
  }

  function run(
    operation: BulkSessionOperation,
    options: { projectId?: number; tags?: string[] } = {},
  ) {
    if (selectedVisibleIds.length === 0) return
    mutation.mutate(buildBulkRequest(operation, selectedVisibleIds, options))
  }

  const tags = parseTagInput(tagInput)
  const actionDisabled = mutation.isPending || selectedVisibleIds.length === 0

  return (
    <details className="relative">
      <summary
        className="cursor-pointer select-none"
        style={{ ...controlStyle, display: 'block', listStyle: 'none', cursor: 'pointer' }}
      >
        Bulk{selectedVisibleIds.length ? ` (${selectedVisibleIds.length})` : ''}
      </summary>
      <div
        className="absolute"
        style={{
          top: 32,
          left: 0,
          zIndex: 50,
          width: 310,
          padding: 8,
          background: 'var(--surface)',
          border: '1px solid var(--border-strong)',
          boxShadow: 'var(--shadow-2)',
        }}
      >
        <div className="flex justify-between items-center" style={{ fontSize: 'var(--text-xs)', marginBottom: 6 }}>
          <strong>Selected sessions</strong>
          <button onClick={selectAll} disabled={mutation.isPending} style={controlStyle}>
            {selectedVisibleIds.length === visibleIds.length ? 'Clear' : 'All'}
          </button>
        </div>
        <div style={{ maxHeight: 130, overflowY: 'auto', borderBottom: '1px solid var(--border)', paddingBottom: 6 }}>
          {sessions.map((session) => (
            <label key={session.id} className="flex items-center gap-1.5" style={{ fontSize: 'var(--text-xs)', padding: '2px 0' }}>
              <input
                type="checkbox"
                checked={selectedVisibleIds.includes(session.id)}
                disabled={mutation.isPending}
                onChange={() => toggle(session.id)}
              />
              <span className="truncate">{session.name} · {projectName(projects, session.project_id)}</span>
            </label>
          ))}
        </div>

        <div className="flex gap-1" style={{ marginTop: 7 }}>
          <select
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
            aria-label="Assign selected sessions to project"
            style={{ ...controlStyle, flex: 1, minWidth: 0 }}
          >
            <option value="">Assign project…</option>
            {projects?.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
          <button
            onClick={() => run('assign_project', { projectId: Number(projectId) })}
            disabled={actionDisabled || !projectId}
            style={controlStyle}
          >
            Assign
          </button>
        </div>

        <div className="flex gap-1" style={{ marginTop: 5 }}>
          <input
            value={tagInput}
            onChange={(event) => setTagInput(event.target.value)}
            placeholder="Tags, comma-separated"
            aria-label="Bulk session tags"
            style={{ ...controlStyle, flex: 1, minWidth: 0 }}
          />
          <button onClick={() => run('add_tags', { tags })} disabled={actionDisabled || !tags.length} style={controlStyle}>Add</button>
          <button
            onClick={() => run('replace_tags', { tags })}
            disabled={actionDisabled || !tags.length}
            style={controlStyle}
          >
            Replace
          </button>
        </div>

        <div className="flex gap-1" style={{ marginTop: 5 }}>
          <button onClick={() => run('archive')} disabled={actionDisabled} style={controlStyle}>Archive</button>
          <input
            value={deleteConfirm}
            onChange={(event) => setDeleteConfirm(event.target.value)}
            placeholder="Type DELETE"
            aria-label="Confirm bulk delete"
            style={{ ...controlStyle, flex: 1, minWidth: 0 }}
          />
          <button
            onClick={() => setToDelete(sessions.filter((s) => selectedVisibleIds.includes(s.id)))}
            disabled={mutation.isPending || !canDelete(deleteConfirm, selectedVisibleIds.length)}
            style={{ ...controlStyle, color: 'var(--danger)' }}
          >
            Delete
          </button>
        </div>

        <div style={{ marginTop: 4, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          Delete also removes photos uploaded through the browser. Folders imported in place are kept.
        </div>

        <div style={{ minHeight: 17, marginTop: 6, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          {mutation.isPending && 'Applying…'}
          {mutation.isError && <span style={{ color: 'var(--danger)' }}>Bulk operation failed</span>}
          {result && !mutation.isPending && <span>{summarizeBulkResults(result)}</span>}
        </div>
        {result?.outcomes.filter((outcome) => !outcome.ok).map((outcome) => (
          <div key={outcome.session_id} style={{ fontSize: 'var(--text-xs)', color: 'var(--danger)' }}>
            #{outcome.session_id}: {outcome.error}
          </div>
        ))}
        {result?.outcomes.some((outcome) => outcome.error?.includes('Projects, Compare')) && (
          <button onClick={() => setRequestedTab('compare')} style={{ ...controlStyle, marginTop: 4 }}>
            Open Compare
          </button>
        )}
      </div>
      <ConfirmDialog
        open={toDelete.length > 0}
        title={deleteTitle(toDelete)}
        description={<>
          <ul style={{ maxHeight: '40vh', overflowY: 'auto', overflowWrap: 'anywhere' }}>
            {toDelete.map((session) => (
              <li key={session.id}>{session.name} · {projectName(projects, session.project_id)}</li>
            ))}
          </ul>
          Photos uploaded through the browser will also be deleted. Folders imported in place are kept.
        </>}
        confirmLabel="Delete sessions"
        danger
        onCancel={() => { setToDelete([]); setDeleteConfirm('') }}
        onConfirm={() => {
          mutation.mutate(buildBulkRequest('delete', toDelete.map((s) => s.id), { confirm: deleteConfirm }))
          setToDelete([])
          setDeleteConfirm('')
        }}
      />
    </details>
  )
}
