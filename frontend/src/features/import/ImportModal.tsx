import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { DragEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { uploadBrowserImport, type BrowserUploadFilePlan, type BrowserUploadProgress } from '../../shared/api/browserUpload'
import { get, post } from '../../shared/api/client'
import { addImportedSession } from '../../shared/api/mutations'
import { useSessionProgress, watchImport } from '../../shared/api/useSessionProgress'
import { Caution } from '../../shared/components/Badge'
import { Button } from '../../shared/components/Button'
import { Choice } from '../../shared/components/Choice'
import { Field } from '../../shared/components/Field'
import { Icon } from '../../shared/components/Icon'
import { Progress } from '../../shared/components/Progress'
import { useToast } from '../../shared/hooks/useToast'
import type { CaptureSource } from '../../shared/pipeline/stages'
import { projectIdForApi, useMapStore } from '../../shared/stores/mapStore'
import { countOf } from '../../shared/utils/count'
import { evenly } from '../../shared/utils/evenly'
import type { Session, SessionProgress } from '../../types/api'
import { useQuickReport } from '../map/hooks/useQuickReport'
import { projectName, useProjects } from '../sessions/useProjects'
import { formatBytes } from '../storage/formatBytes'
import TeslaImportForm from '../tesla/TeslaImportForm'
import Imported from './Imported'
import { dropped, picked, sortOut, type Chosen } from './chosenPhotos'
import { validateImportPath } from './validateImportPath'

const KINDS: Record<CaptureSource, string> = { drone: 'Drone photos', tesla: 'Tesla Dashcam' }

/** A photo that only the browser has yet. Its address is given back when it goes, and one that is
    no picture leaves its place grey. */
function LocalPhoto({ file }: { file: File }) {
  const show = useCallback((img: HTMLImageElement) => {
    const address = URL.createObjectURL(file)
    img.src = address
    return () => URL.revokeObjectURL(address)
  }, [file])
  return <img ref={show} className="fm-picture" alt="" decoding="async" onError={(event) => event.currentTarget.removeAttribute('src')} />
}

function openSession(id: number) {
  const { setSession, setRequestedTab } = useMapStore.getState()
  setSession(id)
  setRequestedTab('overview')
}

/** How an import ended whose window was closed before. */
function tell({ id, name }: Session, end: SessionProgress | undefined) {
  const { addToast } = useToast.getState()
  if (end?.status === 'done') addToast(`The photos of ${name} are imported`, 'success', { label: 'Open', onClick: () => openSession(id) })
  else addToast(`${name}: ${end?.error ?? 'it is not known how the import ended'}`, 'error')
}

function leftOutText({ photos, other }: Chosen): string | null {
  const names = other.slice(0, 3).join(', ') + (other.length > 3 ? ` and ${other.length - 3} more` : '')
  if (photos.length) return other.length ? `${countOf(other.length, 'file')} left out, as only JPEG photos can be used: ${names}` : null
  return `There is no JPEG photo in it${names && `, only ${names}`}.`
}

const holdsFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files')

interface Props {
  /** What it starts with. */
  kind?: CaptureSource
  onClose: () => void
}

/** The window that brings photos or clips in, from choosing them to the new session. */
export default function ImportModal({ kind: first = 'drone', onClose }: Props) {
  const qc = useQueryClient()
  const { data: projects = [] } = useProjects()
  // Asked again and again, so that it goes on by itself once the app runs again.
  const stopped = useQuery({ queryKey: ['health'], queryFn: () => get('/health'), refetchInterval: 5000, retry: false }).isError

  const [kind, setKind] = useState(first)
  // The form for clips stays once it was open, so switching keeps what was typed.
  const [clipsOpened, setClipsOpened] = useState(first === 'tesla')
  const [clipsBusy, setClipsBusy] = useState(false)
  const [projectId, setProjectId] = useState(() => projectIdForApi(useMapStore.getState().selectedProjectId))
  /** What was typed as the name. Until then it is the folder's. */
  const [typed, setTyped] = useState<string | null>(null)
  const [onServer, setOnServer] = useState(false)
  const [path, setPath] = useState('')
  const [chosen, setChosen] = useState<Chosen | null>(null)
  const [sent, setSent] = useState<BrowserUploadProgress | null>(null)

  const dialog = useRef<HTMLDialogElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const folderButton = useRef<HTMLButtonElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const upload = useRef<AbortController | null>(null)
  // State lags a second click; this does not.
  const starting = useRef(false)
  const open = useRef(true)
  const titleId = useId()
  const missingId = useId()

  const photos = chosen?.photos ?? []
  const folder = onServer ? path.split(/[\\/]/).filter(Boolean).at(-1) : chosen?.folder
  const name = typed ?? (kind === 'drone' && folder ? folder : '')

  const start = useMutation({
    mutationFn: async () => {
      if (onServer) return post<Session>('/sessions/import', { name: name.trim(), folder_path: path.trim(), project_id: projectId })
      upload.current = new AbortController()
      return (await uploadBrowserImport({
        name: name.trim(), projectId, files: photos, signal: upload.current.signal, onProgress: setSent,
      })).session
    },
    onSuccess: (session) => {
      addImportedSession(qc, session)
      watchImport(qc, session.id, (end) => { if (!open.current) tell(session, end) })
    },
    onSettled: () => { starting.current = false },
  })
  const session = start.data
  const { data: progress, isLoadingError: lost } = useSessionProgress(session?.id ?? null)
  const step = start.isPending ? 'sending'
    : !session || progress?.status === 'error' ? 'choosing'
      : lost || progress?.status === 'unknown' ? 'lost'
        : progress?.status === 'done' ? 'done' : 'reading'
  const { data: report, isLoadingError: reportFailed } = useQuickReport(step === 'done' && session ? session.id : null)
  const busy = step === 'sending' || clipsBusy

  const reading = 'Reading the photos'
  const heading = clipsBusy ? 'Opening the recordings' : {
    choosing: 'Import',
    sending: onServer ? reading : 'Uploading the photos',
    reading,
    done: report ? `${countOf(report.total_frames, 'photo')} imported` : reportFailed ? 'The photos are imported' : 'Checking the photos',
    lost: 'It is not known how the import ended',
  }[step]

  useEffect(() => {
    open.current = true
    if (dialog.current && !dialog.current.open) dialog.current.showModal()
    folderButton.current?.focus()
    return () => { open.current = false }
  }, [])

  // What was pressed is gone or off by then, and the title says what is happening.
  const before = useRef(heading)
  useEffect(() => {
    if (before.current !== heading) title.current?.focus()
    before.current = heading
  }, [heading])

  const close = () => dialog.current?.close()

  function take(files: BrowserUploadFilePlan[]) {
    const now = sortOut(files)
    start.reset()
    setOnServer(false)
    setChosen(now)
    if (!typed?.trim()) setTyped(null)
    if (now.photos.length) nameInput.current?.focus()
  }

  function again() {
    start.reset()
    setChosen(null)
    setPath('')
    setTyped(null)
  }

  const missing = (onServer ? validateImportPath(path) : photos.length ? null : 'Choose a folder with photos first.')
    ?? (name.trim() ? null : 'Give the session a name first.')
  const failure = start.error
    ? start.error.name === 'AbortError' ? 'The upload was cancelled.' : start.error.message
    : progress?.status === 'error' ? progress.error ?? 'The photos could not be read.' : null
  const leftOut = !onServer && chosen && leftOutText(chosen)

  const fields = (
    <div className="fm-two">
      <Field label={typed === null && name ? 'Session name, from the folder' : 'Session name'}>
        {(control) => (
          <input {...control} ref={nameInput} type="text" maxLength={200} autoComplete="off" spellCheck={false}
            value={name} onChange={(event) => setTyped(event.target.value)} />
        )}
      </Field>
      <Field label="Project">
        {(control) => (
          <select {...control} value={projectId ?? ''} onChange={(event) => setProjectId(Number(event.target.value) || null)}>
            {[...new Set([null, ...projects.map(({ id }) => id), projectId])].map((id) => (
              <option key={id} value={id ?? ''}>{projectName(projects, id)}</option>
            ))}
          </select>
        )}
      </Field>
    </div>
  )

  const choosing = onServer ? (
    <div>
      <Field label="Folder in imports/ on the server" hint="Copy the photos into it first. Write its path as seen from imports/, such as 2026-05-02-field-a.">
        {(control) => (
          <input {...control} type="text" autoFocus autoComplete="off" spellCheck={false} value={path} onChange={(event) => setPath(event.target.value)} />
        )}
      </Field>
      <Button variant="quiet" className="fm-flush" onClick={() => setOnServer(false)}>Photos on this computer</Button>
    </div>
  ) : (
    <div className="fm-chosen" data-none={photos.length ? undefined : ''}>
      <p>
        {photos.length
          ? <><strong>{folder || 'Chosen photos'}</strong> <span className="fm-muted">{countOf(photos.length, 'photo')}, {formatBytes(photos.reduce((sum, { file }) => sum + file.size, 0))}</span></>
          : 'Drop a folder with the JPEG photos of one flight here, or choose it.'}
      </p>
      <div>
        <Button ref={folderButton} variant="ghost" autoFocus onClick={() => fileInput.current?.click()}>
          {photos.length ? 'Choose another folder' : 'Choose a folder'}
        </Button>
        <Button variant="quiet" onClick={() => setOnServer(true)}>Folder on the server</Button>
      </div>
    </div>
  )

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      className="fm-window fm-import-window"
      onCancel={(event) => { if (busy) event.preventDefault() }}
      // Pressed twice, Escape would close it all the same.
      {...(busy && { closedby: 'none' })}
      onClose={onClose}
      onDragOver={(event) => { if (holdsFiles(event)) event.preventDefault() }}
      onDrop={(event) => {
        if (!holdsFiles(event)) return
        event.preventDefault()
        if (kind === 'drone' && step === 'choosing') void dropped(event.dataTransfer).then(take, () => take([]))
      }}
    >
      <header>
        <h2 key={heading} id={titleId} ref={title} tabIndex={-1}>{heading}</h2>
        {!busy && <Button variant="quiet" className="fm-square" aria-label="Close" onClick={close}><Icon name="close" /></Button>}
      </header>

      {step === 'choosing' && (
        <Choice
          label="What to import" options={KINDS} value={kind} disabled={clipsBusy}
          onChange={(next) => { setKind(next); if (next === 'tesla') setClipsOpened(true) }}
        />
      )}
      {stopped && (
        <p role="alert" className="fm-error">
          The app has stopped. Start it again, then come back here. In a terminal: <code>python -m backend</code>
        </p>
      )}

      {clipsOpened && (
        <div hidden={kind !== 'tesla'}>
          <TeslaImportForm name={name} projectId={projectId} stopped={stopped} onBusyChange={setClipsBusy} onClose={close}>
            {kind === 'tesla' && fields}
          </TeslaImportForm>
        </div>
      )}

      {session && (step === 'done' || step === 'lost') && (
        <>
          {step === 'done' ? <Imported session={session} skipped={progress?.skipped} /> : <p>The photos that were read by then are in the new session.</p>}
          <div className="fm-ask">
            <Button variant="ghost" onClick={again}>Import more</Button>
            <Button onClick={() => { openSession(session.id); close() }}>Open this session</Button>
          </div>
        </>
      )}

      {kind === 'drone' && step !== 'done' && step !== 'lost' && (
        <form
          className="fm-stack"
          onSubmit={(event) => {
            event.preventDefault()
            if (missing || starting.current) return
            starting.current = true
            start.mutate()
          }}
        >
          {/* This attribute lets one choose a folder. It is in every browser, but not in React's types. */}
          <input
            ref={fileInput} type="file" accept="image/jpeg,.jpg,.jpeg" multiple hidden {...{ webkitdirectory: '' }}
            onChange={(event) => {
              const files = picked(event.target.files!)
              event.target.value = '' // so that the same folder can be chosen again
              if (files.length) take(files)
            }}
          />
          {photos.length > 0 && !onServer && (
            <div className="fm-few">{evenly(photos, 14).map((photo) => <LocalPhoto key={photo.path} file={photo.file} />)}</div>
          )}
          {step === 'choosing' && (
            <>
              {choosing}
              {leftOut && <Caution role="status">{leftOut}</Caution>}
              {fields}
              {failure && <p role="alert" className="fm-error">{failure}</p>}
            </>
          )}
          {step === 'sending' && !onServer && sent && (
            <>
              <p>{formatBytes(sent.uploadedBytes)} of {formatBytes(sent.totalBytes)}. Keep this page open until all of it is there.</p>
              <Progress label="Upload" value={(sent.uploadedBytes / Math.max(1, sent.totalBytes)) * 100} />
            </>
          )}
          {step === 'reading' && (
            <>
              <p>{progress?.total ? `${progress.processed} of ${countOf(progress.total, 'photo')}. ` : ''}You can close this window. The import goes on.</p>
              <Progress label="Import" value={progress?.total ? (progress.processed / progress.total) * 100 : undefined} />
            </>
          )}

          <div className="fm-ask">
            {step === 'choosing' && <p id={missingId} role="status">{missing}</p>}
            {step === 'sending'
              ? !onServer && <Button variant="ghost" onClick={() => upload.current?.abort()}>Cancel upload</Button>
              : <Button variant="ghost" onClick={close}>{step === 'reading' ? 'Close' : 'Cancel'}</Button>}
            {step === 'choosing' && (
              <Button type="submit" disabled={!!missing || stopped} aria-describedby={missing ? missingId : undefined}>
                {onServer ? 'Import' : 'Upload and import'}
              </Button>
            )}
          </div>
        </form>
      )}
    </dialog>
  )
}
