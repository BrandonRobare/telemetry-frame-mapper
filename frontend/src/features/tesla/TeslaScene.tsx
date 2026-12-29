import ReadError from '../../shared/components/ReadError'
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiUrl, del, get } from '../../shared/api/client'
import Button from '../../shared/components/Button'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import EmptyState from '../../shared/components/EmptyState'
import { isLiveJobStatus } from '../../shared/jobs/status'
import { useMapStore } from '../../shared/stores/mapStore'
import type { components } from '../../types/api.generated'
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

function Viewer({ sessionId, scene, about, visible }: {
  sessionId: number; scene: Scene; about: SceneView; visible: boolean
}) {
  const root = useRef<HTMLDivElement>(null)
  const viewer = useRef<SplatViewerHandle | null>(null)
  const drawn = useRef<ReturnType<typeof createTeslaScene> | null>(null)
  const first = about.cameras[0]!.t_us
  const last = about.cameras.at(-1)!.t_us
  const [time, setTime] = useState(first)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const container = root.current!
    const made = createTeslaScene(viewOf(about.cameras), container.clientWidth / container.clientHeight || 1)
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
        setReady(true)
      },
      onError: () => setError('The scene could not be opened.'),
    })
    return () => {
      made.dispose()
      dispose()
      viewer.current = null
      drawn.current = null
    }
  }, [sessionId, scene.id, about])

  useEffect(() => {
    if (ready && viewer.current) setRendering(viewer.current, visible)
  }, [ready, visible])

  function show(from: 'car' | 'above', at = time) {
    const [now, made] = [viewer.current, drawn.current]
    if (!now || !made) return
    made.overlay.visible = from === 'above'
    const front = made.moveTo(at / 1e6)
    made.setView(now, from === 'above' ? made.overview : front)
    now.forceRenderNextFrame()
  }

  const sky = about.background?.map((v) => Math.round(v * 255)).join(' ')
  return (
    <>
      <div
        ref={root}
        className="fm-scene-canvas"
        tabIndex={0}
        role="application"
        aria-label="3D scene"
        aria-describedby="tesla-scene-keys"
        data-theme="dark"
        onKeyDown={(event) => {
          if (event.ctrlKey || event.metaKey || event.altKey || !viewer.current) return
          if (moveCamera(viewer.current, event.key, event.shiftKey)) event.preventDefault()
        }}
        onPointerDown={(event) => event.currentTarget.focus({ preventScroll: true })}
        style={{ flex: 1, minHeight: 0, position: 'relative', background: sky ? `rgb(${sky})` : 'var(--bg)' }}
      />
      <p id="tesla-scene-keys" className="sr-only">
        Arrow keys orbit, Shift with the arrow keys pans, + and − zoom, and 0 returns to the first view.
      </p>
      <div className="flex items-center gap-3 flex-wrap text-sm" style={{ padding: '8px 12px', borderTop: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)' }}>
        {error ? (
          <p role="alert" style={{ color: 'var(--danger)', margin: 0 }}>{error}</p>
        ) : (
          <>
            <Button variant="ghost" size="sm" disabled={!ready} onClick={() => show('car')}>From the car</Button>
            <Button variant="ghost" size="sm" disabled={!ready} onClick={() => show('above')}>From above</Button>
            <input
              type="range" aria-label="Along the drive" aria-valuetext={formatTime(time)} disabled={!ready}
              min={first} max={last} step={100_000} value={time} style={{ flex: 1, minWidth: 120 }}
              onChange={(event) => {
                const at = Number(event.target.value)
                setTime(at)
                show('car', at)
              }}
            />
            <span style={{ fontVariantNumeric: 'tabular-nums' }}>{formatTime(time)}</span>
            <span role="status" style={{ color: 'var(--text-muted)' }}>{ready ? '' : 'Loading the scene…'}</span>
          </>
        )}
      </div>
    </>
  )
}

function movingCars(pictures: number | null) {
  if (pictures === null) return 'Moving cars were not looked for.'
  if (pictures === 0) return 'No moving cars were taken out.'
  return `Moving cars were taken out of ${pictures.toLocaleString()} ${pictures === 1 ? 'picture' : 'pictures'}.`
}

const viewKey = (sessionId: number, sceneId: number) => ['tesla-scene-view', sessionId, sceneId]
const windowOf = (s: Scene) => `${formatTime(s.start_us)} to ${formatTime(s.end_us)}, built ${new Date(s.created_at).toLocaleString()}`

function OpenScene({ sessionId, scene, visible }: { sessionId: number; scene: Scene; visible: boolean }) {
  const { data, error } = useQuery({
    queryKey: viewKey(sessionId, scene.id),
    queryFn: () => get<SceneView>(`/sessions/${sessionId}/tesla/scenes/${scene.id}/view`),
    staleTime: Infinity, // a finished scene never changes
    retry: false,
  })
  if (error) return <p role="alert" className="p-4" style={{ color: 'var(--danger)' }}>{error.message}</p>
  if (!data) return <p className="p-4" style={{ color: 'var(--text-muted)' }}>Loading…</p>
  return (
    <>
      <p className="text-xs" style={{ margin: 0, padding: '0 12px 8px', color: 'var(--text-muted)' }}>
        {movingCars(data.pictures_without_moving_cars)}
      </p>
      <Viewer sessionId={sessionId} scene={scene} about={data} visible={visible} />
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
  return (
    <div className="flex flex-col flex-1" style={{ minHeight: 0, minWidth: 0 }}>
      <h1 className="sr-only">Scene</h1>
      {isLoadingError ? (
        <ReadError />
      ) : !scenes ? (
        <p className="p-4" style={{ color: 'var(--text-muted)' }}>Loading…</p>
      ) : !scene ? (
        <EmptyState
          heading="h2"
          title={live ? 'The scene is being built' : 'No 3D scene yet'}
          description={live ? buildStep(live) : 'Save a window of a drive under Clips, then build a scene from it in Reconstruct.'}
          actionLabel="Open Reconstruct"
          onAction={() => setRequestedTab('reconstruct')}
        />
      ) : (
        <>
          <div className="flex items-center gap-2 flex-wrap text-sm" style={{ padding: '8px 12px', color: 'var(--text)' }}>
            {finished.length > 1 && (
              <label className="flex items-center gap-2">
                Scene
                <select value={scene.id} onChange={(event) => { remove.reset(); setTeslaSceneId(Number(event.target.value)) }}>
                  {finished.map((s) => <option key={s.id} value={s.id}>{windowOf(s)}</option>)}
                </select>
              </label>
            )}
            <Button variant="ghost" size="sm" onClick={() => { remove.reset(); setDoomed(scene) }}>Delete scene</Button>
            {remove.error && <p role="alert" style={{ color: 'var(--danger)', margin: 0 }}>{remove.error.message}</p>}
          </div>
          <OpenScene key={scene.id} sessionId={sessionId} scene={scene} visible={visible} />
        </>
      )}
      <ConfirmDialog
        open={doomed !== null}
        title="Delete scene?"
        description={doomed && `Delete the scene of ${windowOf(doomed)}? This cannot be undone. The clips are not touched.`}
        confirmLabel="Delete scene"
        danger
        loading={remove.isPending}
        onCancel={() => setDoomed(null)}
        onConfirm={() => { if (doomed) remove.mutate(doomed) }}
      />
    </div>
  )
}
