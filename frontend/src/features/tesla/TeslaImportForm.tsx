import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ApiError, post } from '../../shared/api/client'
import { addImportedSession } from '../../shared/api/mutations'
import { Caution } from '../../shared/components/Badge'
import Button from '../../shared/components/Button'
import { projectIdForApi, useMapStore } from '../../shared/stores/mapStore'
import type { Session } from '../../types/api'
import { useSettings } from '../settings/api'
import { teslaCaptureKey } from './useTeslaCapture'

interface Props {
  name: string
  onNameChange: (name: string) => void
  backendDown: boolean
  onBusyChange: (busy: boolean) => void
  onClose: () => void
}

/** Quotes come along with a copied path on some systems. */
const unquote = (line: string) => line.trim().replace(/^(["'])(.*)\1$/, '$2')

const why = (error: unknown) => (error instanceof Error ? error.message : 'The request failed.')

/** Choose recordings, create a session for them and start the first inspection. The
    locations live only in this form, which goes away with the dialog. */
export default function TeslaImportForm({ name, onNameChange, backendDown, onBusyChange, onClose }: Props) {
  const roots = useSettings().data?.tesla?.media_roots
  const [typed, setTyped] = useState<string | null>(null)
  const [files, setFiles] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sessionId, setSessionId] = useState<number | null>(null)
  // State lags a second click; this does not.
  const running = useRef(false)
  const queryClient = useQueryClient()
  const projectId = useMapStore((s) => projectIdForApi(s.selectedProjectId))
  const setSession = useMapStore((s) => s.setSession)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)

  const folder = typed ?? roots?.[0] ?? ''
  const lines = files.split('\n').map(unquote).filter(Boolean)
  const noRoots = roots?.length === 0
  const ready = sessionId !== null || (!noRoots && !!name.trim() && (lines.length > 0 || !!unquote(folder)))

  function open(id: number) {
    setSession(id)
    setRequestedTab('review')
    onClose()
  }

  async function createSession(): Promise<number | null> {
    let step = 'Could not use that location'
    try {
      const { selection_id } = await post<{ selection_id: string }>(
        '/tesla/selections', lines.length ? { files: lines } : { folder: unquote(folder) },
      )
      step = 'Could not create the session'
      const session = await post<Session>('/sessions/tesla', {
        selection_id, name: name.trim(), project_id: projectId,
      })
      addImportedSession(queryClient, session)
      setSession(session.id)
      setSessionId(session.id)
      return session.id
    } catch (err) {
      setError(`${step}: ${why(err)}`)
      return null
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (running.current || !ready) return
    running.current = true
    setBusy(true)
    onBusyChange(true) // the dialog must not close part way
    setError(null)
    const id = sessionId ?? await createSession()
    let started = false
    if (id !== null) {
      try {
        await post(`/sessions/${id}/tesla/inspect`)
        started = true
      } catch (err) {
        // 409: an inspection is already running, which is what was wanted.
        if (err instanceof ApiError && err.status === 409 && /already being inspected/.test(err.message)) started = true
        else setError(`The session was created, but the inspection did not start: ${why(err)}`)
      }
    }
    running.current = false
    setBusy(false)
    onBusyChange(false)
    if (id !== null && started) {
      // The page behind may have asked before the inspection started, and an answer of "not
      // inspected" is not asked again. Reset also drops a question still on its way.
      void queryClient.resetQueries({ queryKey: teslaCaptureKey(id) })
      open(id)
    }
  }

  const locked = busy || sessionId !== null

  return (
    <form aria-label="Tesla Dashcam recordings" onSubmit={(e) => void submit(e)} className="flex flex-col gap-3 text-xs">
      <label className="flex flex-col gap-1.5" style={{ color: 'var(--text-muted)' }}>
        Session name
        <input className="fm-control" value={name} maxLength={200} autoComplete="off" disabled={locked}
          onChange={(e) => onNameChange(e.target.value)} />
      </label>

      {noRoots ? (
        <Caution role="status">
          No folder is allowed for dashcam recordings yet. Add tesla.media_roots to config.yaml, for
          example a list holding the folder that contains your TeslaCam folder.
        </Caution>
      ) : (
        <>
          <label className="flex flex-col gap-1.5" style={{ color: 'var(--text-muted)' }}>
            Folder
            <input className="fm-control" list="tesla-media-roots" value={folder} autoComplete="off" spellCheck={false}
              disabled={locked || lines.length > 0} onChange={(e) => setTyped(e.target.value)} />
          </label>
          <datalist id="tesla-media-roots">
            {roots?.map((root) => <option key={root} value={root} />)}
          </datalist>
          <p style={{ color: 'var(--text-muted)', margin: 0 }}>
            The full location of a folder inside one listed in tesla.media_roots. The recordings are
            only read.
          </p>
          <details>
            <summary className="cursor-pointer" style={{ color: 'var(--text)', minHeight: 24 }}>
              Choose single files instead
            </summary>
            <label className="flex flex-col gap-1.5" style={{ color: 'var(--text-muted)', marginTop: 6 }}>
              File locations, one per line
              <textarea className="fm-control" rows={4} value={files} spellCheck={false} autoComplete="off"
                disabled={locked} onChange={(e) => setFiles(e.target.value)} />
            </label>
            {lines.length > 0 && (
              <p role="status" style={{ color: 'var(--text-muted)', margin: '4px 0 0' }}>
                These files are used instead of the folder.
              </p>
            )}
          </details>
        </>
      )}

      {error && (
        <p role="alert" className="rounded" style={{
          margin: 0, padding: '8px 12px', background: 'var(--danger-soft)',
          border: '1px solid var(--danger-accent)', color: 'var(--danger)',
        }}>
          {error}
        </p>
      )}
      {busy && <p role="status" style={{ color: 'var(--text-muted)', margin: 0 }}>Working…</p>}

      <div className="fm-import-actions flex gap-2 justify-end flex-wrap">
        {!busy && (
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            {sessionId === null ? 'Cancel' : 'Close'}
          </Button>
        )}
        {sessionId !== null && !busy && (
          <Button type="button" variant="ghost" size="sm" onClick={() => open(sessionId)}>Open the session</Button>
        )}
        <Button type="submit" size="sm" disabled={busy || backendDown || !ready}>
          {sessionId === null ? 'Create and inspect' : 'Try the inspection again'}
        </Button>
      </div>
    </form>
  )
}
