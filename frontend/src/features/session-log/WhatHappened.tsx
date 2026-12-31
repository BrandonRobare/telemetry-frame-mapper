import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import { StatusBadge } from '../../shared/components/Badge'
import ReadError from '../../shared/components/ReadError'
import { reconstructionStatusBadge, runTitle } from '../../shared/jobs/status'
import { formatMoment } from '../../shared/utils/day'
import type { LogEntryOut, Session } from '../../types/api'
import { ofBuild, ofRun } from '../jobs/useRuns'
import { useImages } from '../review/useImages'
import { useAllJobsForSession } from '../splat/queries'
import { isBuildOf, useTeslaBuilds } from '../tesla/useTeslaScenes'

interface Happening {
  at: string | null
  text: string
  failed?: boolean
}

const time = (at: string | null) => Date.parse(at ?? '') || 0
const early = (a: Happening, b: Happening) => time(a.at) - time(b.at)

/** From the first photo to the last run, the oldest first. */
export default function WhatHappened({ session }: { session: Session }) {
  const flight = session.source === 'tesla' ? null : session.id
  const { data: log, isLoadingError } = useQuery<LogEntryOut[]>({
    queryKey: ['session-log', session.id],
    queryFn: () => get<LogEntryOut[]>(`/session-log?session_id=${session.id}`),
    refetchInterval: 10_000,
  })
  const { data: photos = [] } = useImages(flight)
  const { data: runs = [] } = useAllJobsForSession(flight)
  const { data: builds = [] } = useTeslaBuilds(flight === null)

  const taken = photos.filter((photo) => photo.timestamp).map((photo) => ({ at: photo.timestamp, text: 'First photo' })).sort(early)
  const ended = [...runs.map(ofRun), ...builds.filter((build) => isBuildOf(build, session)).map(ofBuild)].filter((entry) => entry.ended)
  const since: Happening[] = [
    // A drive's import, and one from before the log, left no entry.
    ...(log?.some((entry) => entry.event_type?.startsWith('import')) ? [] : [{ at: session.imported_at, text: 'Imported' }]),
    ...(log ?? []).map((entry) => ({
      at: entry.timestamp,
      text: entry.message ?? entry.event_type?.replaceAll('_', ' ') ?? '–',
      failed: entry.event_type === 'import_error',
    })),
    ...ended.map(({ run, ended: at, status }) => ({
      at,
      text: `${run ? runTitle(run.id) : 'Dashcam scene'} ${reconstructionStatusBadge(status).label.toLowerCase()}`,
      failed: status === 'failed',
    })),
  ]
  // The photos come first, whatever time zone the camera's clock was in.
  const happened: Happening[] = [
    ...taken.slice(0, 1),
    ...taken.slice(1).slice(-1).map(({ at }) => ({ at, text: `Last photo, ${photos.length} in all` })),
    ...since.sort(early),
  ]

  return (
    <section aria-label="What happened">
      <div className="fm-head"><h2>What happened</h2></div>
      {isLoadingError ? <ReadError what="what happened" /> : log && (
        <ol className="fm-happened">
          {happened.map(({ at, text, failed }, i) => (
            <li key={i}>
              <time dateTime={at ?? undefined}>{at ? formatMoment(at) : '–'}</time>
              {failed ? <StatusBadge kind="failed" label={text} /> : <span>{text}</span>}
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
