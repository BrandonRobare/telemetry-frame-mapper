import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { useMapStore } from '../../shared/stores/mapStore'
import { useToast } from '../../shared/hooks/useToast'
import { runTitle } from '../../shared/jobs/status'
import type { GeoTransform, CoverageGapCell, Annotation } from '../../types/api'
import { worldToGps } from './useViewerCoords'
import type { LocatePoint } from './useViewerCoords'
import { lookAtPoint, mountPlyViewer, moveCamera, setClickToFocus, setRendering } from './plyViewer'
import type { SplatViewerHandle } from './plyViewer'
import type { ActiveTool, MeasurePoint, SemanticOverlay } from './types'
import LabelPopover from './LabelPopover'
import FlythroughControls from './FlythroughControls'
import PresentationOverlay from './PresentationOverlay'
import type { MeasureMode, SavedMeasurement } from './measureDrawing'
import { SceneContext } from './scene'
import type { SceneControls } from './scene'
import { sceneFileUrl, useSceneFile } from './sceneFile'
import SceneSurface from './SceneSurface'
import {
  useAnnotationLayer, useCoverageGapLayer, useLayerLoadFailure, useMeasurementLayer, useSavedLayer,
  useSemanticLayer,
} from './sceneLayers'
import { useCanvasTools } from './useCanvasTools'
import { useFlythrough } from './useFlythrough'
import { usePresentation } from './usePresentation'

interface SplatCanvasProps {
  reconstructionId: number
  coverageGaps: CoverageGapCell[] | null
  showCoverageGaps: boolean
  semanticOverlay: SemanticOverlay | null
  visibleSemanticClasses: Set<number>
  showSemanticOverlay: boolean
  activeTool: ActiveTool
  geoTransform: GeoTransform | undefined
  annotations: Annotation[]
  /** The saved measurements. */
  saved?: SavedMeasurement[]
  measurePoints: MeasurePoint[]
  measureMode: MeasureMode | null
  onMeasurePoint: (pt: MeasurePoint) => void
  onMeasureClose: () => void
  onUndoPoint?: () => void
  /** Changes whenever the drawing is cleared; clicks still being placed belong to the old one. */
  drawing: number
  /** Where a click lands; null while that is not known yet, and then clicks do nothing. */
  locateClick: LocatePoint | null
  presenting: boolean
  onEnterPresentation: () => void
  onExitPresentation: () => void
  /** False while the panel is hidden: nothing is drawn and playback stops. */
  visible?: boolean
  /** Publish the camera so the map beside the scene follows it. */
  followMap?: boolean
  /** A point to turn the view to; a new object each time it is asked for. */
  focus?: { x: number; y: number; z: number } | null
  onLeaveTool?: () => void
  /** The button that chose this scene is gone, so the scene takes the keyboard. */
  takeFocus?: boolean
  /** The panels on the scene. */
  children?: ReactNode
}

const NONE: SavedMeasurement[] = []
const nothing = () => {}

export default function SplatCanvas({
  reconstructionId,
  coverageGaps,
  showCoverageGaps,
  semanticOverlay,
  visibleSemanticClasses,
  showSemanticOverlay,
  activeTool,
  geoTransform,
  annotations,
  saved = NONE,
  measurePoints,
  measureMode,
  onMeasurePoint,
  onMeasureClose,
  onUndoPoint = nothing,
  drawing,
  locateClick,
  presenting,
  onEnterPresentation,
  onExitPresentation,
  visible = true,
  followMap = false,
  focus = null,
  onLeaveTool = nothing,
  takeFocus = false,
  children,
}: SplatCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<SplatViewerHandle | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [viewerReady, setViewerReady] = useState(false)
  const queryClient = useQueryClient()
  const { addToast } = useToast()

  const {
    flythroughKeyframes, recording, flythroughMessage, setFlythroughMessage, flythroughStatus,
    renderVideo, captureCurrentKeyframe, previewFlythrough, recordFlythrough, stopPreview,
    stopFlythrough,
  } = useFlythrough(reconstructionId, viewerRef, containerRef)

  const file = useSceneFile(
    { preview: sceneFileUrl(reconstructionId, 'preview'), full: sceneFileUrl(reconstructionId, 'full') }, viewerRef, viewerReady,
  )
  const onLoadError = useLayerLoadFailure()

  // The layer and tool hooks are called in the order their effects must run.
  useMeasurementLayer({ viewerRef, viewerReady, onLoadError, points: measurePoints, mode: measureMode })
  useSavedLayer({ viewerRef, viewerReady, onLoadError, saved })

  const createAnnotation = useMutation({
    mutationFn: (body: { label: string; lat: number; lon: number; alt_m: number; color: string }) =>
      post<Annotation>(`/reconstruction/${reconstructionId}/annotations`, body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['annotations', reconstructionId] }) },
    onError: (err: Error) => addToast(err.message || 'Could not add the note', 'error'),
  })

  const {
    presentationDisplay, enterPresentation, jumpToKeyframe, togglePause, changeSpeed, stopPlayback,
  } = usePresentation({
    viewerRef, presenting, flythroughKeyframes, annotations, geoTransform,
    setFlythroughMessage, onEnterPresentation, onExitPresentation,
  })

  // Viewer init
  useEffect(() => {
    if (!containerRef.current) return
    const dispose = mountPlyViewer(containerRef.current, sceneFileUrl(reconstructionId, 'preview'), {
      onReady(viewer) {
        viewerRef.current = viewer
        setLoading(false)
        setViewerReady(true)
      },
      onError(message) {
        setError(message)
        setLoading(false)
      },
    })

    return () => {
      setViewerReady(false)
      stopFlythrough()
      stopPlayback()
      dispose()
      viewerRef.current = null
    }
  }, [reconstructionId, stopFlythrough, stopPlayback])

  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer || !viewerReady) return
    setRendering(viewer, visible)
    if (visible) return
    stopFlythrough()
    if (presenting) onExitPresentation()
  }, [visible, viewerReady, presenting, stopFlythrough, onExitPresentation])

  useEffect(() => {
    const viewer = viewerRef.current
    if (viewer && viewerReady && focus) lookAtPoint(viewer, focus)
  }, [focus, viewerReady])

  const focusScene = () => containerRef.current?.focus({ preventScroll: true })
  useEffect(() => {
    if (takeFocus) containerRef.current?.focus({ preventScroll: true })
  }, [takeFocus])

  // Sync 3D camera → Leaflet via syncedViewport.
  // Only while the map is beside the scene: nothing consumes the synced viewport
  // otherwise, and OrbitControls fires `change` at pointer-move rate (#664).
  useEffect(() => {
    if (!followMap || !viewerReady || !geoTransform) return
    const viewer = viewerRef.current
    if (!viewer) return

    const controls = viewer.controls ?? null
    if (!controls) return

    let frame: number | null = null

    function publish() {
      frame = null
      const v = viewerRef.current
      if (!v?.camera || !geoTransform) return
      const cam = v.camera
      const gps = worldToGps({ x: cam.position.x, y: cam.position.y, z: cam.position.z }, geoTransform)
      if (!gps) return
      const dist = cam.position.distanceTo(controls.target)
      const zoom = Math.max(1, Math.min(20, Math.round(20 - Math.log2(Math.max(dist, 0.001)))))
      useMapStore.getState().setSyncedViewport({ lat: gps.lat, lon: gps.lon, zoom, source: '3d' })
    }

    // Coalesce to one store write per frame; a drag emits many `change` events
    // between paints and the mini-map can only show the last one anyway.
    function onCameraChange() {
      if (frame === null) frame = requestAnimationFrame(publish)
    }

    controls.addEventListener('change', onCameraChange)
    // Where the camera is now, once the map has had a chance to listen.
    onCameraChange()
    return () => {
      if (frame !== null) cancelAnimationFrame(frame)
      controls.removeEventListener('change', onCameraChange)
    }
  }, [followMap, viewerReady, geoTransform])

  // While a tool is active a click places a point, so it must not also move the camera:
  // every corner would be placed in a different view.
  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer || !viewerReady || activeTool === 'none') return
    setClickToFocus(viewer, false)
    return () => setClickToFocus(viewer, true)
  }, [activeTool, viewerReady])

  const { clickNote, pendingAnnotation, setPendingAnnotation, placing, placeAtCentre, finish, undo } = useCanvasTools({
    viewerRef, containerRef, viewerReady, activeTool, geoTransform, onMeasurePoint, onMeasureClose,
    onUndoPoint, drawing, locateClick,
  })
  useCoverageGapLayer({ viewerRef, viewerReady, onLoadError, coverageGaps, showCoverageGaps })
  useSemanticLayer({ viewerRef, viewerReady, onLoadError, semanticOverlay, showSemanticOverlay, visibleSemanticClasses })
  useAnnotationLayer({ viewerRef, viewerReady, onLoadError, annotations, geoTransform })

  const controls: SceneControls = {
    ready: viewerReady,
    file,
    corners: measurePoints.length + placing,
    clickNote, finish, undo,
    reset: () => { if (viewerRef.current) moveCamera(viewerRef.current, '0', false) },
    focus: focusScene,
    recording,
    present() {
      stopPreview()
      return enterPresentation()
    },
    flythrough: (
      <FlythroughControls
        reconstructionId={reconstructionId}
        viewCount={flythroughKeyframes.length}
        recording={recording}
        message={flythroughMessage}
        status={flythroughStatus}
        onAddView={captureCurrentKeyframe}
        onPreview={() => {
          void previewFlythrough().then((finished) => {
            if (finished) setFlythroughMessage('Preview complete.')
          })
        }}
        onRecord={() => { void recordFlythrough() }}
        onServerRender={() => renderVideo.mutate(flythroughKeyframes)}
      />
    ),
  }

  function closeNote() {
    setPendingAnnotation(null)
    focusScene()
  }

  return (
    <>
      {error ? (
        <div className="fm-scene-cover">
          <p style={{ color: 'var(--danger)' }}>The scene could not be opened: {error}</p>
          <a href={sceneFileUrl(reconstructionId, 'full')} download={`splat_${reconstructionId}.ply`} className="fm-button">
            Download the scene (PLY)
          </a>
        </div>
      ) : (
        <SceneSurface
          label={`3D scene of ${runTitle(reconstructionId).toLowerCase()}`}
          containerRef={containerRef}
          viewerRef={viewerRef}
          placing={activeTool !== 'none'}
          onEnter={placeAtCentre}
          onLeaveTool={onLeaveTool}
        />
      )}
      {loading && <div className="fm-scene-cover">Loading the scene…</div>}
      {!presenting && <SceneContext value={controls}>{children}</SceneContext>}
      {viewerReady && presenting && (
        <PresentationOverlay
          keyframeIndex={presentationDisplay.keyframeIndex}
          keyframeCount={flythroughKeyframes.length}
          paused={presentationDisplay.paused}
          speed={presentationDisplay.speed}
          callout={presentationDisplay.callout}
          onTogglePause={togglePause}
          onPrev={() => jumpToKeyframe(-1)}
          onNext={() => jumpToKeyframe(1)}
          onSpeedChange={changeSpeed}
          onExit={onExitPresentation}
        />
      )}
      {!presenting && pendingAnnotation && geoTransform && (
        <LabelPopover
          screenX={pendingAnnotation.screenPos.x}
          screenY={pendingAnnotation.screenPos.y}
          onSave={(label, color) => {
            const gps = worldToGps(pendingAnnotation.worldPos, geoTransform)
            if (gps) {
              createAnnotation.mutate({ label, lat: gps.lat, lon: gps.lon, alt_m: gps.alt, color })
            }
            // Not when it is stored: by then something else may be being drawn.
            onLeaveTool()
            closeNote()
          }}
          onCancel={closeNote}
        />
      )}
    </>
  )
}
