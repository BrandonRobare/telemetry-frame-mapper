import { useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ApiError, post } from '../../shared/api/client'
import { addImportedSession } from '../../shared/api/mutations'
import { Caution } from '../../shared/components/Badge'
import Button from '../../shared/components/Button'
import { Field } from '../../shared/components/Field'
import { Fold } from '../../shared/components/Fold'
import { useMapStore } from '../../shared/stores/mapStore'
import type { Session } from '../../types/api'
import { useSettings } from '../settings/api'
import { teslaCaptureKey } from './useTeslaCapture'

interface Props {
  name: string
  projectId: number | null
  /** The app does not answer. */
  stopped: boolean
  onBusyChange: (busy: boolean) => void
  onClose: () => void
  /** The fields for the name and the project. */
  children: ReactNode
}

/** Quotes come along with a copied path on some systems. */
const unquote = (line: string) => line.trim().replace(/^(["'])(.*)\1$/, '$2')

const why = (error: unknown) => (error instanceof Error ? error.message : 'The request failed.')

/** Choose recordings, create a session for them and start the first inspection. The
    locations live only in this form, which goes away with the window. */
export default function TeslaImportForm({ name, projectId, stopped, onBusyChange, onClose, children }: Props) {
  const roots = useSettings().data?.tesla?.media_roots
  const [typed, setTyped] = useState<string | null>(null)
  const [files, setFiles] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sessionId, setSessionId] = useState<number | null>(null)
  // State lags a second click; this does not.
  const running = useRef(false)
  const id = useId()
  const queryClient = useQueryClient()
  const setSession = useMapStore((s) => s.setSession)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)

  const folder = typed ?? roots?.[0] ?? ''
  const lines = files.split('\n').map(unquote).filter(Boolean)
  const noRoots = roots?.length === 0
  const missing = sessionId !== null ? null
    : noRoots ? 'No folder is allowed yet.'
      : !lines.length && !unquote(folder) ? 'Write the folder first.'
        : name.trim() ? null : 'Give the session a name first.'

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
    if (running.current || missing) return
    running.current = true
    setBusy(true)
    onBusyChange(true) // the window must not close part way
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

  return (
    <form aria-label="Tesla Dashcam recordings" className="fm-stack" onSubmit={(e) => void submit(e)}>
      <fieldset className="fm-stack" disabled={busy || sessionId !== null}>
        {noRoots ? (
          <Caution role="status">
            No folder is allowed for dashcam recordings yet. Add tesla.media_roots to config.yaml, for
            example a list holding the folder that contains your TeslaCam folder.
          </Caution>
        ) : (
          <>
            <Field label="Folder" hint="The full location of a folder inside one listed in tesla.media_roots. The recordings are only read.">
              {(control) => (
                <input {...control} list={`${id}-roots`} value={folder} autoComplete="off" spellCheck={false}
                  disabled={lines.length > 0} onChange={(e) => setTyped(e.target.value)} />
              )}
            </Field>
            <datalist id={`${id}-roots`}>{roots?.map((root) => <option key={root} value={root} />)}</datalist>
            <Fold title="Choose single files instead">
              <Field label="File locations, one per line">
                {(control) => (
                  <textarea {...control} rows={4} value={files} spellCheck={false} autoComplete="off" onChange={(e) => setFiles(e.target.value)} />
                )}
              </Field>
            </Fold>
            {lines.length > 0 && <p role="status">These files are used instead of the folder.</p>}
          </>
        )}
        {children}
      </fieldset>

      {error && <p role="alert" className="fm-error">{error}</p>}

      <div className="fm-ask">
        <p id={`${id}-missing`} role="status">{missing}</p>
        <Button variant="ghost" disabled={busy} onClick={onClose}>{sessionId === null ? 'Cancel' : 'Close'}</Button>
        {sessionId !== null && <Button variant="ghost" disabled={busy} onClick={() => open(sessionId)}>Open the session</Button>}
        <Button
          type="submit" disabled={!!missing || stopped} aria-describedby={missing ? `${id}-missing` : undefined}
          loading={busy} loadingLabel="Working…"
        >
          {sessionId === null ? 'Create and inspect' : 'Try the inspection again'}
        </Button>
      </div>
    </form>
  )
}
