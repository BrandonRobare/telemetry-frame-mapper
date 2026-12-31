import { StatusBadge } from '../../shared/components/Badge'
import { Button } from '../../shared/components/Button'
import EmptyState from '../../shared/components/EmptyState'
import { Fold } from '../../shared/components/Fold'
import { Numbers } from '../../shared/components/Numbers'
import Picture from '../../shared/components/Picture'
import { Progress } from '../../shared/components/Progress'
import ReadError from '../../shared/components/ReadError'
import { formatDuration, formatSeconds, isLiveJobStatus, reconstructionStatusBadge } from '../../shared/jobs/status'
import { useMapStore } from '../../shared/stores/mapStore'
import { formatDay, formatMoment } from '../../shared/utils/day'
import { useWaitsFor } from '../reconstruct/queries'
import { Cancel, Finished, Steps, TimeSoFar } from '../reconstruct/RunParts'
import { useStarted } from '../reconstruct/useStarted'
import NewScene from './NewScene'
import { formatTime } from './time'
import { ROLES, useTeslaCapture, useTeslaDrives, type TeslaDrive } from './useTeslaCapture'
import { buildSteps, teslaScenesKey, useSceneView, useTeslaBuilds, useTeslaScenes, type TeslaScene } from './useTeslaScenes'

const nameOf = ({ id }: Pick<TeslaScene, 'id'>) => `Scene ${id}`
const isFailed = ({ state }: TeslaScene) => state === 'failed' || state === 'interrupted'
const badgeOf = ({ state }: TeslaScene) =>
  state === 'interrupted' ? { label: 'Interrupted', kind: 'failed' as const } : reconstructionStatusBadge(state)
const lengthOf = ({ start_us, end_us }: TeslaScene) => formatSeconds((end_us - start_us) / 1e6)

/** When a scene's build began and ended, which its job keeps. */
function useBuildOf(scene: TeslaScene | undefined) {
  const build = useTeslaBuilds(scene !== undefined).data?.find(({ id }) => id === scene?.job_id)
  return {
    started: build?.started_at ?? null,
    took: build?.started_at && build.completed_at ? formatDuration(build.started_at, build.completed_at) : null,
  }
}

/** The scene being built: how far it is, and its steps. */
function Building({ scene, last }: { scene: TeslaScene; last: TeslaScene | undefined }) {
  const waiting = scene.state === 'pending'
  const waitsFor = useWaitsFor(waiting)
  const { started } = useBuildOf(scene)
  const { took } = useBuildOf(last)
  return (
    <div className="fm-parts">
      <section aria-label="Progress">
        <div className="fm-far">
          {!waiting && <span className="fm-number">{Math.floor(scene.progress_pct)}%</span>}
          <span role="status">{waiting ? 'Queued' : 'Building the scene'}</span>
        </div>
        {waiting ? <p>{waitsFor ?? 'Loading…'}</p> : <Progress label={`${nameOf(scene)}: progress`} value={scene.progress_pct} />}
        <Numbers
          columns={4}
          of={{
            'Time so far': started && <TimeSoFar since={started} />,
            ...(last && { [`${nameOf(last)} took`]: took }),
            Length: lengthOf(scene),
          }}
        />
      </section>
      <Steps steps={buildSteps(scene)} />
      <section aria-label="Meanwhile">
        <p className="fm-muted">You can use the other screens meanwhile. Keep the app open.</p>
      </section>
    </div>
  )
}

/** What a build made, or why it made nothing. */
function Result({ sessionId, scene, drives }: { sessionId: number; scene: TeslaScene; drives: TeslaDrive[] }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const setTeslaSceneId = useMapStore((s) => s.setTeslaSceneId)
  const complete = scene.state === 'complete'
  const { took } = useBuildOf(scene)
  const { data: view } = useSceneView(sessionId, scene.id, complete)
  const cars = view?.pictures_without_moving_cars
  const drive = drives.find(({ digest }) => digest === scene.digest)
  return (
    <>
      {complete && <Picture src={scene.picture} alt="" />}
      <p className="fm-muted">{[formatDay(scene.created_at), took && `took ${took}`].filter(Boolean).join(', ')}</p>
      {scene.error && <p className="fm-run-error">{scene.error}</p>}
      {complete && (
        <Numbers
          columns={2}
          of={{
            Pictures: scene.pictures?.toLocaleString(),
            Length: lengthOf(scene),
            Cameras: ROLES.length, // a scene needs all of them
            'Moving cars': view && (cars === null ? 'Not looked for' : cars === 0 ? 'None found' : 'Taken out'),
          }}
        />
      )}
      <p>{`From ${formatTime(scene.start_us)} to ${formatTime(scene.end_us)} of ${drive ? formatMoment(drive.start_time) : 'a drive that is no longer listed'}.`}</p>
      {complete && (
        <Button variant="ghost" onClick={() => { setTeslaSceneId(scene.id); setRequestedTab('splat') }}>Open scene</Button>
      )}
    </>
  )
}

/** A drive's Reconstruct: the part of it to use, and the scenes built from such parts. */
function Scenes({ sessionId }: { sessionId: number }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const { data: scenes, isLoadingError } = useTeslaScenes(sessionId)
  const capture = useTeslaCapture(sessionId)
  const found = capture.data?.pages[0]
  const listed = useTeslaDrives(sessionId, found?.manifest_state === 'ready' ? found.digest : null)
  const drives = listed.data?.drives ?? []
  const [first, ...rest] = drives.filter((d) => d.window_saved)
  const live = scenes?.find((s) => isLiveJobStatus(s.state))
  const failed = !live && scenes?.[0] && isFailed(scenes[0]) ? scenes[0] : undefined
  const others = scenes?.filter((s) => s !== live && s !== failed) ?? []
  const newest = others.find((s) => s.state === 'complete')
  const onStarted = useStarted(live?.id)

  const error = capture.error ?? listed.error
  const form = error ? <p role="alert" className="fm-error">{error.message}</p>
    : first ? <NewScene sessionId={sessionId} drives={[first, ...rest]} connected={found!.media_available} scenes={others} live={live} onStarted={onStarted} />
      : !found || (found.manifest_state === 'ready' && !listed.data) ? <p role="status">Loading…</p> : (
        <EmptyState
          heading="h2"
          title="No part of a drive is saved yet"
          description="In Clips, measure a drive, choose the part to use and save it. A scene is built from that part."
          actionLabel="Open Clips"
          onAction={() => setRequestedTab('review')}
        />
      )
  return (
    <div className="fm-split">
      <div className="fm-main">
        <div className="fm-main-head">
          <h1 id="in-work" tabIndex={-1}>{!scenes ? 'Reconstruct' : live ? nameOf(live) : failed ? nameOf(failed) : 'New scene'}</h1>
          {live && (
            <Cancel
              label="Cancel build" what={nameOf(live).toLowerCase()} stays="The clips and the earlier scenes stay."
              path={`/jobs/queue/${live.job_id}/cancel`} off={false} refresh={[teslaScenesKey(sessionId), ['tesla-builds']]}
            />
          )}
          {failed && <StatusBadge {...badgeOf(failed)} />}
        </div>
        {isLoadingError ? <ReadError what="the scenes" /> : !scenes ? <p role="status">Loading…</p> : (
          <>
            {live && <Building scene={live} last={newest} />}
            {live ? <Fold title={<h2>New scene</h2>}>{form}</Fold> : (
              <>
                {failed && (
                  <>
                    <p className="fm-run-error">{failed.error}</p>
                    <div className="fm-head mt-4"><h2>New scene</h2></div>
                  </>
                )}
                {form}
              </>
            )}
          </>
        )}
      </div>
      {others.length > 0 && (
        <Finished title="All scenes" all={others} first={newest ?? others[0]!} name={nameOf} badge={badgeOf}>
          {(scene) => <Result sessionId={sessionId} scene={scene} drives={drives} />}
        </Finished>
      )}
    </div>
  )
}

export default function TeslaReconstruct() {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  return sessionId === null ? null : <Scenes key={sessionId} sessionId={sessionId} />
}
