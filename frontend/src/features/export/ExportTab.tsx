import { useState } from 'react'
import { apiUrl } from '../../shared/api/client'
import EmptyState from '../../shared/components/EmptyState'
import Picture from '../../shared/components/Picture'
import ReadError from '../../shared/components/ReadError'
import { runName } from '../../shared/jobs/status'
import { ScreenLoading } from '../../shared/navigation/ScreenLoading'
import { latestScene } from '../../shared/pipeline/stages'
import { useSessionSource } from '../../shared/pipeline/useSessionSource'
import { useMapStore } from '../../shared/stores/mapStore'
import type { Job } from '../../types/api'
import { useSession } from '../map/hooks/useSession'
import { useImages } from '../review/useImages'
import { useAllJobsForSession } from '../splat/queries'
import { NoRunFiles, PhotoFiles, RunFiles } from './FileRows'
import ShareLinks from './ShareLinks'

function SurveyReport({ sessionId, run }: { sessionId: number; run: Job | undefined }) {
  const { data: images } = useImages(sessionId)
  const photo = images?.find(({ usable }) => usable) ?? images?.[0]
  const href = apiUrl(`/export/survey-report?session_id=${sessionId}`)
  return (
    <section aria-label="Survey report" className="fm-stack">
      <div className="fm-head"><h2>Survey report</h2></div>
      <Picture src={run?.picture ?? (photo ? `/images/${photo.id}/thumb` : null)} alt="" />
      <p>Photos, checks, runs and notes of this session on a few pages. For a PDF, print it and choose “Save as PDF”.</p>
      <div className="flex flex-wrap gap-2">
        <a className="fm-button" href={`${href}&format=html`} target="_blank" rel="noopener noreferrer">Open or print</a>
        <a className="fm-button" data-variant="quiet" href={`${href}&format=json`} download={`survey_report_session_${sessionId}.json`}>JSON</a>
      </div>
    </section>
  )
}

/** All that can be taken out of a flight: files on the left, the report and links beside them. */
function Files({ sessionId }: { sessionId: number }) {
  const { data: session, isLoadingError: sessionFailed } = useSession(sessionId)
  const { data: jobs, isLoadingError: runsFailed } = useAllJobsForSession(sessionId)
  const [chosen, setChosen] = useState<number | null>(null)
  const runs = (jobs ?? []).filter(({ status }) => status === 'complete').sort((a, b) => b.id - a.id)
  const run = runs.find(({ id }) => id === chosen) ?? latestScene(runs) ?? runs[0]
  const failed = sessionFailed || runsFailed

  return (
    <div className="fm-split">
      <div className="fm-main">
        <div className="fm-main-head">
          <h1>Export</h1>
          {run && (
            <label className="flex items-center gap-2">
              Files from
              <select value={run.id} onChange={(event) => setChosen(Number(event.target.value))}>
                {runs.map((one) => <option key={one.id} value={one.id}>{runName(one)}</option>)}
              </select>
            </label>
          )}
        </div>
        {failed ? <ReadError what="the session" /> : !session || !jobs ? <p role="status">Loading…</p> : (
          <div className="fm-files">
            {run ? <RunFiles run={run} /> : <NoRunFiles />}
            <PhotoFiles sessionId={sessionId} />
          </div>
        )}
      </div>
      {session && jobs && (
        <aside className="fm-about" aria-label="Report and links">
          <SurveyReport sessionId={sessionId} run={run} />
          {run && <ShareLinks run={run} runs={runs} name={session.name} />}
        </aside>
      )}
    </div>
  )
}

export default function ExportTab() {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const source = useSessionSource()
  if (sessionId === null) {
    return (
      <EmptyState
        title="No session selected"
        description="Choose a session to take its 3D scene, maps and report out of the app."
        actionLabel="Open Overview"
        onAction={() => setRequestedTab('overview')}
      />
    )
  }
  if (source === 'tesla') {
    return (
      <EmptyState
        title="A drive’s scene cannot be exported yet"
        description="You can look around in it here in the app."
        actionLabel="Open View"
        onAction={() => setRequestedTab('splat')}
      />
    )
  }
  if (source === undefined) return <ScreenLoading />
  return <Files key={sessionId} sessionId={sessionId} />
}
