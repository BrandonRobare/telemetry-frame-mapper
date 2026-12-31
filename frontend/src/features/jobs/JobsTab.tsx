import { useCallback, useState } from 'react'
import { Button } from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import ReadError from '../../shared/components/ReadError'
import { SkeletonRow } from '../../shared/components/Skeleton'
import { Table } from '../../shared/components/Table'
import { isLiveReconstructionStatus } from '../../shared/api/reconstructionStatusEvents'
import { RECONSTRUCTION_STATUS_BADGES, runName } from '../../shared/jobs/status'
import { useMapStore } from '../../shared/stores/mapStore'
import type { Job } from '../../types/api'
import { useSessions } from '../sessions/useSessions'
import { isBuildOf } from '../tesla/useTeslaScenes'
import { RunDetails } from './RunDetails'
import { RunRow } from './RunRow'
import ThisComputer from './ThisComputer'
import { useRuns, type Entry } from './useRuns'

const FINISHED = (Object.keys(RECONSTRUCTION_STATUS_BADGES) as Job['status'][]).filter((status) => !isLiveReconstructionStatus(status))

/** What a search looks through. */
const wordsOf = ({ run, status, error }: Entry, session: string | undefined) =>
  [session, run ? runName(run) : 'dashcam scene', status, error].join(' ').toLowerCase()

export default function JobsTab() {
  const { entries: all, loading, failed, showOlder, loadingOlder } = useRuns()
  const { data: sessions } = useSessions(null)
  // The build of a drive that has just been added can be known before the drive is.
  const entries = all.filter(({ build, live }) => !build || live || !sessions || sessions.some((s) => isBuildOf(build, s)))
  const setSession = useMapStore((s) => s.setSession)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const [query, setQuery] = useState('')
  const [state, setState] = useState('')
  const [toggled, setToggled] = useState<Record<string, boolean>>({})
  const [startedId, setStartedId] = useState<number | null>(null)
  // A run is started again from far down the list; bring the new one into view.
  const showStarted = useCallback((row: HTMLElement | null) => row?.scrollIntoView?.({ block: 'nearest' }), [])

  const sessionOf = ({ sessionId }: Entry) => sessions?.find((s) => s.id === sessionId)
  const needle = query.trim().toLowerCase()
  const shown = entries.filter((entry) =>
    (!state || (state === 'live' ? entry.live : entry.status === state)) && wordsOf(entry, sessionOf(entry)?.name).includes(needle))

  // The reason of a run that has just failed is what one comes here for.
  const lastEnded = entries.find((entry) => !entry.live)
  const lastFailure = lastEnded?.status === 'failed' ? lastEnded : undefined

  return (
    <div className="fm-split">
      <div className="fm-main">
        <div className="fm-main-head">
          <h1>Activity</h1>
          {entries.length > 0 && (
            <div className="fm-tools">
              <span className="fm-search">
                <Icon name="search" />
                <input type="search" aria-label="Search runs" placeholder="Search runs" maxLength={100} value={query} onChange={(e) => setQuery(e.target.value)} />
              </span>
              <select aria-label="State" value={state} onChange={(e) => setState(e.target.value)}>
                <option value="">All states</option>
                <option value="live">Running</option>
                {FINISHED.map((status) => <option key={status} value={status}>{RECONSTRUCTION_STATUS_BADGES[status].label}</option>)}
              </select>
            </div>
          )}
        </div>
        {failed && <ReadError what="every run" />}
        {loading ? Array.from({ length: 4 }, (_, i) => <SkeletonRow key={i} />)
          : entries.length === 0 ? !failed && <p>No run yet. Runs start in Reconstruct.</p>
            : shown.length === 0 ? <p>No run found{query.trim() && ` for “${query.trim()}”`}.{showOlder && ' Older runs are not on this list yet.'}</p>
              : (
                <Table label="Runs" columns={['Run', 'State', 'Photos', 'Started', 'Took']}>
                  {shown.map((entry) => {
                    const open = toggled[entry.key] ?? entry === lastFailure
                    return (
                      <RunRow
                        key={entry.key}
                        entry={entry}
                        session={sessionOf(entry)}
                        open={open}
                        onToggle={() => setToggled({ ...toggled, [entry.key]: !open })}
                        rowRef={entry.run && entry.run.id === startedId ? showStarted : undefined}
                      >
                        <RunDetails entry={entry} onStarted={setStartedId} />
                        <Button
                          variant="quiet"
                          onClick={() => {
                            setSession(entry.sessionId)
                            setRequestedTab('overview')
                          }}
                        >
                          Open this session
                        </Button>
                      </RunRow>
                    )
                  })}
                </Table>
              )}
        {showOlder && !loading && <Button variant="ghost" loading={loadingOlder} onClick={showOlder}>Show older runs</Button>}
      </div>
      <ThisComputer />
    </div>
  )
}
