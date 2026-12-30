import Button from '../../shared/components/Button'
import EmptyState from '../../shared/components/EmptyState'
import { Icon, type IconName } from '../../shared/components/Icon'
import LogoMark from '../../shared/components/LogoMark'
import Picture from '../../shared/components/Picture'
import ReadError from '../../shared/components/ReadError'
import { SOURCES } from '../../shared/navigation/screens'
import type { PipelineStage, StageState } from '../../shared/pipeline/stages'
import { usePipelineStatus, type PipelineStatus } from '../../shared/pipeline/usePipelineStatus'
import { useMapStore } from '../../shared/stores/mapStore'
import { capital } from '../../shared/utils/capital'
import { countOf } from '../../shared/utils/count'
import { formatDay } from '../../shared/utils/day'
import type { Image, Session } from '../../types/api'
import { useQuickReport } from '../map/hooks/useQuickReport'
import { useImages } from '../review/useImages'
import { useDefects } from '../session-log/defects'
import { useFlightEntries } from '../session-log/flightEntries'
import SessionNotes from '../sessions/SessionNotes'
import { useSessions } from '../sessions/useSessions'
import { useReconstructionDetails } from '../splat/queries'
import PhotoCheck from './PhotoCheck'
import { countedRun, pictureLine, placedText, stepTexts } from './steps'

interface Props {
  onImport?: () => void
}

const STEP_ICONS: Record<Exclude<StageState, 'pending'>, IconName> = {
  done: 'check', active: 'right', unknown: 'right', blocked: 'warn', needs_review: 'warn', stale: 'warn', failed: 'warn',
}

const STRIP = 7

/** A few photos from the whole flight, evenly apart. */
function strip(photos: Image[]): Image[] {
  const good = photos.filter((p) => p.usable)
  const from = good.length ? good : photos
  if (from.length <= STRIP) return from
  return Array.from({ length: STRIP }, (_, i) => from[Math.round((i * (from.length - 1)) / (STRIP - 1))]!)
}

/** The photo that was taken first, a usable one if there is any: the one Projects shows too. */
const firstPhoto = (photos: Image[]) =>
  [...photos].sort((a, b) =>
    Number(!!b.usable) - Number(!!a.usable) || (a.timestamp ?? '9').localeCompare(b.timestamp ?? '9') || a.id - b.id)[0]

function dates({ imported_at }: Session, source: PipelineStatus['source'], taken: string | null | undefined): string {
  const imported = imported_at && `imported ${formatDay(imported_at)}`
  const parts = [taken && `${source === 'tesla' ? 'recorded' : 'photos taken'} ${formatDay(taken)}`, imported].filter(Boolean).join(', ')
  return `${SOURCES[source].badge}.${parts && ` ${capital(parts)}.`}`
}

/** The selected session: its scene or a photo, large, and beside it what it has come to. */
function About({ session, status, onImport }: Props & { session: Session; status: PipelineStatus }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const { source, scene, run, importing, stageList, states } = status
  const flight = source === 'drone' ? session.id : null
  const listed = useSessions(useMapStore((s) => s.selectedProjectId)).data?.find((s) => s.id === session.id)
  const { data: photos = [], isLoadingError: photosFailed } = useImages(flight)
  const { data: report, isLoadingError: reportFailed } = useQuickReport(session.id)
  const { data: details } = useReconstructionDetails(flight && (countedRun(status)?.id ?? null))
  const { data: batteries } = useFlightEntries(flight)
  const { data: defects } = useDefects(flight)

  const placed = placedText(status, details)
  const texts = stepTexts(status, photos, placed)
  const line = pictureLine(status, placed)
  const photo = firstPhoto(photos)
  const nothing = flight !== null && !scene && session.photo_count === 0
  // A tool's output can run to pages and ends with the cause; Activity has all of it.
  const reason = run?.failed ? run.error?.trim().split('\n').at(-1) : null

  const open = (stage: PipelineStage) => {
    if (stage.key === 'import') onImport?.()
    else setRequestedTab(stage.tab)
  }

  return (
    <div className="fm-split">
      <div className="fm-overview-main">
        {importing ? (
          <EmptyState
            heading="h2"
            title="Importing photos"
            description={importing.total ? `${importing.processed} of ${importing.total} so far. You can leave this page.` : 'Looking for the photos.'}
          />
        ) : nothing ? (
          <EmptyState heading="h2" title="No photos yet" description="Choose a folder with the photos of one flight." actionLabel="Import" onAction={onImport} />
        ) : (
          <div className="fm-hero">
            <button
              type="button"
              aria-label={scene ? 'Open the 3D scene' : flight ? 'Open the photos' : 'Open the clips'}
              onClick={() => setRequestedTab(scene ? 'splat' : 'review')}
            >
              {/* Grey until it is known whether there is a scene. */}
              {line ? (
                <Picture
                  key={scene?.id ?? photo?.id}
                  src={scene?.picture ?? (photo && `/images/${photo.id}/file`)}
                  fallback={photo && `/images/${photo.id}/thumb`}
                  alt=""
                />
              ) : <span className="fm-picture" />}
            </button>
            {line && <p className="fm-panel" data-theme="dark"><strong>{line.name}</strong> {line.text}</p>}
          </div>
        )}
        {!importing && photos.length > 0 && (
          <div className="fm-strip">
            {strip(photos).map((p) => <Picture key={p.id} src={`/images/${p.id}/thumb`} alt="" />)}
            <Button variant="quiet" onClick={() => setRequestedTab('review')}>
              {photos.length === 1 ? 'Open the photo' : `All ${countOf(photos.length, 'photo')}`}
              <Icon name="right" size={16} />
            </Button>
          </div>
        )}
      </div>

      <aside className="fm-about" aria-label="About this session">
        <header>
          <h1>{session.name}</h1>
          <p>{dates(session, source, listed?.taken_at)}</p>
        </header>
        {(status.readFailed || photosFailed || reportFailed) && <ReadError what={photosFailed ? 'the photos' : 'everything about this session'} />}
        <section aria-label="Steps">
          <div className="fm-head"><h2>Steps</h2></div>
          <ol className="fm-steps">
            {stageList.map((stage, i) => {
              const state = states[stage.key]
              return (
                <li key={stage.key}>
                  <button type="button" className="fm-option" data-state={state} title={stage.description} onClick={() => open(stage)}>
                    {state === 'pending' ? <span className="fm-step-number" aria-hidden="true">{i + 1}</span> : <Icon name={STEP_ICONS[state]} />}
                    <span>{stage.name}</span>{' '}
                    <span>
                      {texts[stage.key]}
                      {state === 'failed' && reason && <span className="fm-reason"> {reason}</span>}
                    </span>
                  </button>
                </li>
              )
            })}
          </ol>
        </section>
        {report && report.total_frames > 0 && <PhotoCheck report={report} coverage={status.coverage?.coverage_pct} advice={status.state === 'needs_review'} />}
        <SessionNotes session={session} />
        <section aria-label="Log">
          <div className="fm-head">
            <h2>Log</h2>
            <Button variant="quiet" onClick={() => setRequestedTab('session-log')}>Open the log</Button>
          </div>
          {batteries && defects && (batteries.length + defects.length > 0
            ? <p>{countOf(batteries.length, 'battery', 'batteries')}, {countOf(defects.length, 'defect')}.</p>
            : <p className="fm-muted">No batteries or defects noted.</p>)}
        </section>
        <Button variant="quiet" onClick={() => setRequestedTab('compare')}>Compare with another session</Button>
      </aside>
    </div>
  )
}

export default function OverviewTab({ onImport }: Props) {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const inProject = useMapStore((s) => typeof s.selectedProjectId === 'number')
  const status = usePipelineStatus(sessionId)

  if (sessionId === null) {
    if (inProject) {
      return <EmptyState title="No session here yet" description="Import one into this project, or choose another project." actionLabel="Import" onAction={onImport} />
    }
    return (
      <div className="fm-start">
        <LogoMark size={56} />
        <h1>Telemetry Frame Mapper</h1>
        <p>Choose a folder with the photos of one flight to start.</p>
        <Button variant="ghost" onClick={onImport}>Import</Button>
      </div>
    )
  }
  if (!status.session) {
    return (
      <div className="flex-1">
        <h1 className="sr-only">Overview</h1>
        {status.readFailed ? <ReadError what="this session" /> : <p className="p-4">Loading…</p>}
      </div>
    )
  }
  return <About key={sessionId} session={status.session} status={status} onImport={onImport} />
}
