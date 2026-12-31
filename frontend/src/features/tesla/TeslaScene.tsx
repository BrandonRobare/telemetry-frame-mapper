import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiUrl, del, get } from '../../shared/api/client'
import Button from '../../shared/components/Button'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import EmptyState from '../../shared/components/EmptyState'
import { Icon } from '../../shared/components/Icon'
import { OpenButton, Over, OverPanel } from '../../shared/components/Over'
import ReadError from '../../shared/components/ReadError'
import { useOver } from '../../shared/components/useOver'
import { isLiveJobStatus } from '../../shared/jobs/status'
import { useMapStore } from '../../shared/stores/mapStore'
import type { components } from '../../types/api.generated'
import HowToMove from '../splat/HowToMove'
import { mountPlyViewer, moveCamera, setRendering, type SplatViewerHandle } from '../splat/plyViewer'
import { createTeslaScene, prepareSnapshotMesh, type TeslaView } from '../splat/teslaScene'
import { formatTime } from './time'
import { buildStep, teslaScenesKey, useTeslaScenes, type TeslaScene as Scene } from './useTeslaScenes'

type SceneView = components['schemas']['TeslaSceneViewOut']

const AROUND = 8 // scene units shown around the car's path from above

function viewOf(cameras: SceneView['cameras']): TeslaView {
  const axis = (i: 0 | 1 | 2) => cameras.map((c) => c.position[i])
  const edge = (pick: (...v: number[]) => number, by: number) =>
    ([0, 1, 2] as const).map((i) => pick(...axis(i)) + by) as [number, number, number]
  return {
    time_s: cameras[0]!.t_us / 1e6,
    bounds: [...edge(Math.min, -AROUND), ...edge(Math.max, AROUND)],
    cameras: cameras.map(({ t_us, ...pose }) => ({ ...pose, time_s: t_us / 1e6 })),
  }
}

type From = 'car' | 'above'

function Tools({ from, onLook }: { from: From; onLook: (from: From) => void }) {
  const { close } = useOver()
  const look = (next: From) => () => {
    onLook(next)
    close()
  }
  return (
    <div className="fm-rows">
      <Button variant="quiet" aria-pressed={from === 'car'} onClick={look('car')}><Icon name="film" />From the car</Button>
      <Button variant="quiet" aria-pressed={from === 'above'} onClick={look('above')}><Icon name="layers" />From above</Button>
      <hr />
      <Button variant="quiet" onClick={look(from)}><Icon name="undo" />Reset view</Button>
      <HowToMove />
    </div>
  )
}

function Panels({ tools, about }: { tools?: ReactNode; about: ReactNode }) {
  const { narrow, open, close } = useOver()
  return (
    <div className="fm-over-side">
      {narrow && <OpenButton name="tools" at="top"><Icon name="sliders" />Tools</OpenButton>}
      {narrow && open === 'tools' && (
        <OverPanel title="Tools" onClose={close}>
          {tools}
          <div className="fm-line">{about}</div>
        </OverPanel>
      )}
      {!narrow && tools && <section aria-label="Tools" className="fm-panel fm-sheet fm-sheet-tools">{tools}</section>}
      {!narrow && <div className="fm-over-foot"><div className="fm-panel fm-line">{about}</div></div>}
    </div>
  )
}

function movingCars(pictures: number | null) {
  if (pictures === null) return 'Moving cars not looked for'
  if (pictures === 0) return 'No moving cars taken out'
  return `Moving cars taken out of ${pictures.toLocaleString()} ${pictures === 1 ? 'picture' : 'pictures'}`
}

const viewKey = (sessionId: number, sceneId: number) => ['tesla-scene-view', sessionId, sceneId]
const nameOf = (s: Scene) => `Scene ${s.id}, ${formatTime(s.start_us)} to ${formatTime(s.end_us)}`

const START = { time: null as number | null, from: 'car' as From, state: 'loading' as 'loading' | 'ready' | 'failed' }

/** One scene and what moves it. The panels stay when another one is chosen, and with them the focus. */
function OpenScene({ sessionId, scene, visible, choice, actions }: {
  sessionId: number; scene: Scene; visible: boolean; choice: ReactNode; actions: ReactNode
}) {
  const id = useId()
  const root = useRef<HTMLDivElement>(null)
  const viewer = useRef<SplatViewerHandle | null>(null)
  const drawn = useRef<ReturnType<typeof createTeslaScene> | null>(null)
  const { data, error } = useQuery({
    queryKey: viewKey(sessionId, scene.id),
    queryFn: () => get<SceneView>(`/sessions/${sessionId}/tesla/scenes/${scene.id}/view`),
    staleTime: Infinity, // a finished scene never changes
    retry: false,
  })
  const view = error ? undefined : data
  const [at, setAt] = useState({ ...START, scene: scene.id })
  if (at.scene !== scene.id) setAt({ ...START, scene: scene.id })
  const first = view?.cameras[0]!.t_us
  const time = at.time ?? first ?? 0
  const ready = at.state === 'ready'

  useEffect(() => {
    if (!view) return
    const container = root.current!
    const made = createTeslaScene(viewOf(view.cameras), container.clientWidth / container.clientHeight || 1)
    made.overlay.visible = false
    drawn.current = made
    const dispose = mountPlyViewer(container, apiUrl(`/sessions/${sessionId}/tesla/scenes/${scene.id}/splat`), {
      camera: made.front,
      revealImmediately: true,
      threeScene: made.threeScene,
      onReady(instance) {
        prepareSnapshotMesh(instance.splatMesh)
        viewer.current = instance
        made.setView(instance, made.front)
        setAt((now) => ({ ...now, state: 'ready' }))
      },
      onError: () => setAt((now) => ({ ...now, state: 'failed' })),
    })
    return () => {
      made.dispose()
      dispose()
      viewer.current = null
      drawn.current = null
    }
  }, [sessionId, scene.id, view])

  useEffect(() => {
    if (ready && viewer.current) setRendering(viewer.current, visible)
  }, [ready, visible])

  function look(from: From) {
    setAt({ ...at, from })
    if (!viewer.current || !drawn.current) return
    const { overlay, overview, moveTo, setView } = drawn.current
    overlay.visible = from === 'above'
    setView(viewer.current, from === 'above' ? overview : moveTo(time / 1e6))
    viewer.current.forceRenderNextFrame()
  }
  function drive(next: number) {
    setAt({ ...at, time: next })
    if (!viewer.current || !drawn.current) return
    const front = drawn.current.moveTo(next / 1e6)
    // From above only the arrow moves, and the view stays as it was turned.
    if (at.from === 'car') drawn.current.setView(viewer.current, front)
    viewer.current.forceRenderNextFrame()
  }

  const sky = view?.background?.map((v) => Math.round(v * 255)).join(' ')
  return (
    <>
      {view && (
        <div
          key={scene.id}
          ref={root}
          className="fm-scene-canvas"
          tabIndex={0}
          role="application"
          aria-label="3D scene"
          aria-describedby={`${id}-keys`}
          onKeyDown={(event) => {
            if (event.ctrlKey || event.metaKey || event.altKey || !viewer.current) return
            if (moveCamera(viewer.current, event.key, event.shiftKey)) event.preventDefault()
          }}
          onPointerDown={(event) => event.currentTarget.focus({ preventScroll: true })}
          style={{ background: sky && `rgb(${sky})` }}
        />
      )}
      <p id={`${id}-keys`} className="sr-only">
        Arrow keys orbit, Shift with the arrow keys pans, + and − zoom, and 0 returns to the first view.
      </p>
      {!ready && (
        <div className="fm-scene-cover">
          {error || at.state === 'failed'
            ? <p role="alert">{error?.message ?? 'The scene could not be opened.'}</p>
            : <p role="status">Loading the scene…</p>}
        </div>
      )}
      <Over>
        <Panels
          tools={ready && <Tools from={at.from} onLook={look} />}
          about={(
            <>
              {choice}
              {view && <span className="fm-line-name">{movingCars(view.pictures_without_moving_cars)}</span>}
              {actions}
            </>
          )}
        />
        {ready && (
          <div className="fm-panel fm-line fm-over-wide">
            <label htmlFor={`${id}-time`}>Along the drive</label>
            <input
              id={`${id}-time`} type="range" aria-valuetext={formatTime(time)}
              min={first} max={view?.cameras.at(-1)!.t_us} step={100_000} value={time}
              onChange={(event) => drive(Number(event.target.value))}
            />
            <span className="fm-number">{formatTime(time)}</span>
          </div>
        )}
      </Over>
    </>
  )
}

/** View, Scene for a Tesla session: a finished scene, seen from the car or from above. */
export default function TeslaScene({ visible }: { visible: boolean }) {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const wanted = useMapStore((s) => s.teslaSceneId)
  const setTeslaSceneId = useMapStore((s) => s.setTeslaSceneId)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const { data: scenes, isLoadingError } = useTeslaScenes(sessionId)
  const qc = useQueryClient()
  const [doomed, setDoomed] = useState<Scene | null>(null)
  const remove = useMutation({
    mutationFn: (s: Scene) => del(`/sessions/${sessionId}/tesla/scenes/${s.id}`),
    onSuccess: (_, gone) => {
      qc.setQueryData<Scene[]>(teslaScenesKey(sessionId), (all) => all?.filter((s) => s.id !== gone.id))
      setTeslaSceneId(null)
      // A later build can get the same number, so nothing of this one may stay cached.
      qc.removeQueries({ queryKey: viewKey(sessionId!, gone.id) })
    },
    onSettled: () => {
      setDoomed(null)
      return qc.invalidateQueries({ queryKey: teslaScenesKey(sessionId) })
    },
  })
  if (sessionId === null) return null

  const finished = scenes?.filter((s) => s.state === 'complete') ?? []
  const live = scenes?.find((s) => isLiveJobStatus(s.state))
  const scene = finished.find((s) => s.id === wanted) ?? finished[0]
  if (scenes && !scene) {
    return (
      <>
        <h1 className="sr-only">Scene</h1>
        <EmptyState
          heading="h2"
          title={live ? 'The scene is being built' : 'No 3D scene yet'}
          description={live ? buildStep(live) : 'Save a window of a drive under Clips, then build a scene from it in Reconstruct.'}
        >
          <Button variant="ghost" onClick={() => setRequestedTab('reconstruct')}>Open Reconstruct</Button>
        </EmptyState>
      </>
    )
  }
  return (
    <div className="fm-ground" data-theme="dark">
      <h1 className="sr-only">Scene</h1>
      {scene ? (
        <OpenScene
          sessionId={sessionId}
          scene={scene}
          visible={visible}
          choice={finished.length > 1 ? (
            <select
              aria-label="Scene" value={scene.id}
              onChange={(event) => { remove.reset(); setTeslaSceneId(Number(event.target.value)) }}
            >
              {finished.map((s) => <option key={s.id} value={s.id}>{nameOf(s)}</option>)}
            </select>
          ) : <span className="fm-line-name">{nameOf(scene)}</span>}
          actions={(
            <>
              <Button
                variant="quiet" className="fm-square" aria-label="Delete scene"
                onClick={() => { remove.reset(); setDoomed(scene) }}
              >
                <Icon name="bin" />
              </Button>
              {remove.error && <p role="alert">{remove.error.message}</p>}
            </>
          )}
        />
      ) : (
        <div className="fm-scene-cover">{isLoadingError ? <ReadError what="the scenes" /> : <p role="status">Loading…</p>}</div>
      )}
      <ConfirmDialog
        open={doomed !== null}
        title="Delete scene?"
        description={doomed && `${nameOf(doomed)}: this cannot be undone. The clips are not touched.`}
        confirmLabel="Delete scene"
        danger
        loading={remove.isPending}
        onCancel={() => setDoomed(null)}
        onConfirm={() => { if (doomed) remove.mutate(doomed) }}
      />
    </div>
  )
}
