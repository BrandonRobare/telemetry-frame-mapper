import type { ReactNode, Ref } from 'react'
import { StatusBadge } from '../../shared/components/Badge'
import { Icon } from '../../shared/components/Icon'
import Picture from '../../shared/components/Picture'
import { Progress } from '../../shared/components/Progress'
import { RECONSTRUCTION_STATUS_BADGES, formatDuration, reconstructionStatusBadge, runName, runSession } from '../../shared/jobs/status'
import { countOf } from '../../shared/utils/count'
import { formatWhen } from '../../shared/utils/day'
import type { Job, ListedSession } from '../../types/api'
import { useTeslaScenes } from '../tesla/useTeslaScenes'
import type { Entry } from './useRuns'

function State({ entry: { live, status, run }, title, percent }: { entry: Entry; title: string; percent: number }) {
  if (!live) return <StatusBadge {...reconstructionStatusBadge(status, run?.sessions_left_out)} />
  // The build of a drive's scene is only ever `running`.
  const doing = RECONSTRUCTION_STATUS_BADGES[status as Job['status']]?.label ?? 'Building'
  if (status === 'pending' || status === 'cancelling') return <StatusBadge kind="plain" label={doing} />
  return (
    <>
      <strong>{percent}%, {doing.toLowerCase()}</strong>
      <Progress label={`${title}: progress`} value={percent} />
    </>
  )
}

interface Props {
  entry: Entry
  session: ListedSession | undefined
  open: boolean
  onToggle: () => void
  rowRef?: Ref<HTMLTableRowElement>
  /** What an open row shows below itself. */
  children: ReactNode
}

/** A run of a flight, or the build of a drive's scene. */
export function RunRow({ entry, session, open, onToggle, rowRef, children }: Props) {
  const { run, build, live, started, ended, sessionId } = entry
  // The picture, the step and the percent of a build are kept with its scene.
  const { data: scenes } = useTeslaScenes(build ? sessionId : null)
  const scene = scenes?.find((s) => s.job_id === build?.id)
  const name = session?.name ?? `Session ${sessionId}`
  const title = run ? runName(run) : scene ? `Dashcam scene ${scene.id}` : 'Dashcam scene'
  const photos = run ? run.frames_used : scene?.pictures
  const when = started && formatWhen(started)
  const took = started && (live || ended) && formatDuration(started, ended)
  const picture = run ? run.picture : scene?.picture
  const details = `${entry.key}-details`

  return (
    <>
      <tr ref={rowRef}>
        <td>
          <button type="button" className="fm-option fm-run" aria-expanded={open} aria-controls={open ? details : undefined} onClick={onToggle}>
            <Picture src={picture ?? session?.picture} fallback={session?.picture} alt="" />
            <span>
              <strong>{run ? runSession(name, run) : name}</strong>{' '}
              <span>{title} <Icon name={open ? 'down' : 'right'} size={14} /></span>{' '}
              {/* In place of the columns that a narrow list has no room for. */}
              <span className="fm-run-facts">
                {[photos != null && countOf(photos, run ? 'photo' : 'picture'), when, took].filter(Boolean).join(', ')}
              </span>
            </span>
          </button>
        </td>
        <td><State entry={entry} title={title} percent={Math.floor(run?.progress_pct ?? scene?.progress_pct ?? 0)} /></td>
        <td>{photos ?? '–'}</td>
        <td>{when ?? '–'}</td>
        <td>{took || '–'}</td>
      </tr>
      {open && <tr className="fm-run-details" id={details}><td colSpan={5}>{children}</td></tr>}
    </>
  )
}
