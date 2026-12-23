import { useEffect, useMemo, useRef, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { apiUrl, post } from '../../shared/api/client'
import { useMapStore } from '../../shared/stores/mapStore'
import { Skeleton } from '../../shared/components/Skeleton'
import { useToast } from '../../shared/hooks/useToast'
import { downloadBlob } from '../../shared/utils/downloadBlob'
import { easeOut } from '../../shared/motion'
import type { GeoTransform, CoverageGapCell, Annotation, FlythroughStatus } from '../../types/api'
import { SEMANTIC_CLASS_COLORS } from '../../types/api'
import { gpsToWorld, worldToGps, useRayCast } from './useViewerCoords'
import type { LocatePoint, RayCastResult } from './useViewerCoords'
import { addOverlay, mountPlyViewer, setClickToFocus } from './plyViewer'
import type { PlyViewer } from './plyViewer'
import { smoothstep } from './smoothstep'
import { cleanupFlythroughRecording } from './flythroughRecording'
import {
  cycleSpeed,
  interpolateKeyframes,
  scaledSegmentDurationMs,
  selectNarrationCallout,
  stepKeyframeIndex,
  type NarrationPoint,
} from './presentationMode'
import { useFlythroughStatus } from './queries'
import { SEMANTIC_CLASS_NAMES } from './types'
import type { ActiveTool, FlythroughKeyframe, MeasurePoint, SemanticOverlay } from './types'
import LabelPopover from './LabelPopover'
import FlythroughControls from './FlythroughControls'
import PresentationOverlay, { type PresentationCallout } from './PresentationOverlay'
import { GAP_COLORS, GAP_OPACITY, useMeasurementLayer } from './sceneLayers'


// Radius (world units, ~meters) within which a flown-through camera position
const NARRATION_ENTER_RADIUS_M = 6

// Pointer travel between press and release that still counts as a click.
const CLICK_SLOP_PX = 4

interface ClickProgress {
  /** The drawing these clicks belong to. */
  drawing: number
  placing: number
  note: { kind: 'placed' | 'error'; text: string } | null
}

interface PendingAnnotation {
  worldPos: { x: number; y: number; z: number }
  screenPos: { x: number; y: number }
}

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
  onAnnotationCreated: () => void
  measurePoints: MeasurePoint[]
  measureMode: 'measure-dist' | 'measure-area' | 'measure-profile' | 'measure-volume' | null
  onMeasurePoint: (pt: MeasurePoint) => void
  onMeasureClose: () => void
  /** Changes whenever the drawing is cleared; clicks still being placed belong to the old one. */
  drawing: number
  /** Where a click lands; null while that is not known yet, and then clicks do nothing. */
  locateClick: LocatePoint | null
  presenting: boolean
  onEnterPresentation: () => void
  onExitPresentation: () => void
}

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
  onAnnotationCreated,
  measurePoints,
  measureMode,
  onMeasurePoint,
  onMeasureClose,
  drawing,
  locateClick,
  presenting,
  onEnterPresentation,
  onExitPresentation,
}: SplatCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<PlyViewer | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const rafRef = useRef<number | null>(null)
  const presentationRafRef = useRef<number | null>(null)
  const presentationStateRef = useRef({ segment: 0, elapsedInSegment: 0, paused: false, speed: 1 })
  const activeCalloutIdRef = useRef<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [viewerReady, setViewerReady] = useState(false)
  const [pendingAnnotation, setPendingAnnotation] = useState<PendingAnnotation | null>(null)
  const [flythroughKeyframes, setFlythroughKeyframes] = useState<FlythroughKeyframe[]>([])
  const [recording, setRecording] = useState(false)
  const [flythroughMessage, setFlythroughMessage] = useState<string | null>(null)
  const [presentationDisplay, setPresentationDisplay] = useState<{
    keyframeIndex: number
    paused: boolean
    speed: number
    callout: PresentationCallout | null
  }>({ keyframeIndex: 0, paused: false, speed: 1, callout: null })

  const queryClient = useQueryClient()
  const { addToast } = useToast()
  const { data: flythroughStatus } = useFlythroughStatus(reconstructionId)
  const calloutPoints = useMemo<(NarrationPoint & PresentationCallout)[]>(() => {
    if (!geoTransform) return []
    const points: (NarrationPoint & PresentationCallout)[] = []
    for (const ann of annotations) {
      const wp = gpsToWorld({ lat: ann.lat, lon: ann.lon, alt: ann.alt_m }, geoTransform)
      if (!wp) continue
      points.push({ id: ann.id, label: ann.label, color: ann.color, position: [wp.x, wp.y, wp.z] })
    }
    return points
  }, [annotations, geoTransform])
  const { castRay } = useRayCast(viewerRef, containerRef, locateClick)
  const splitPaneActive = useMapStore((s) => s.splitPaneActive)

  useMeasurementLayer({ viewerRef, viewerReady, points: measurePoints, mode: measureMode })

  const createAnnotation = useMutation({
    mutationFn: (body: { label: string; lat: number; lon: number; alt_m: number; color: string }) =>
      post<Annotation>(`/reconstruction/${reconstructionId}/annotations`, body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['annotations', reconstructionId] })
      onAnnotationCreated()
    },
    onError: (err: Error) => addToast(err.message || 'Could not add the annotation', 'error'),
  })

  const renderVideo = useMutation({
    mutationFn: (keyframes: FlythroughKeyframe[]) =>
      post<FlythroughStatus>(`/reconstruction/${reconstructionId}/render-video`, { keyframes }),
    onSuccess: () => {
      setFlythroughMessage('Server render queued.')
      void queryClient.invalidateQueries({ queryKey: ['flythrough-status', reconstructionId] })
    },
    onError: (err: Error) => setFlythroughMessage(err.message),
  })

  function captureCurrentKeyframe() {
    const viewer = viewerRef.current
    const camera = viewer?.camera
    if (!camera) {
      setFlythroughMessage('Camera is not ready.')
      return
    }
    const controls = viewer.controls ?? null
    const target = controls?.target ?? { x: 0, y: 0, z: 0 }
    setFlythroughKeyframes((prev) => [
      ...prev,
      {
        position: [camera.position.x, camera.position.y, camera.position.z],
        target: [target.x, target.y, target.z],
        duration_s: 3,
      },
    ])
    setFlythroughMessage('Keyframe saved.')
  }

  function previewFlythrough(): Promise<void> {
    const viewer = viewerRef.current
    if (!viewer || flythroughKeyframes.length < 2) {
      setFlythroughMessage('Add at least two keyframes.')
      return Promise.resolve()
    }
    const { camera, controls } = viewer

    return new Promise((resolve) => {
      let segment = 0
      let startTime: number | null = null
      rafRef.current = null

      function step(now: number) {
        const current = flythroughKeyframes[segment]
        const next = flythroughKeyframes[segment + 1]
        if (!current || !next) {
          resolve()
          return
        }
        if (startTime === null) startTime = now
        const durationMs = scaledSegmentDurationMs(next.duration_s, 1)
        const t = Math.min(1, (now - startTime) / durationMs)
        const ease = smoothstep(t)
        const { position, target } = interpolateKeyframes(current, next, ease)
        camera.position.set(position[0], position[1], position[2])
        if (controls?.target?.set) controls.target.set(target[0], target[1], target[2])
        controls?.update?.()
        if (t < 1) {
          rafRef.current = window.requestAnimationFrame(step)
          return
        }
        segment += 1
        startTime = now
        if (segment >= flythroughKeyframes.length - 1) {
          rafRef.current = null
          resolve()
        } else {
          rafRef.current = window.requestAnimationFrame(step)
        }
      }

      rafRef.current = window.requestAnimationFrame(step)
    })
  }

  async function recordFlythrough() {
    const canvas = containerRef.current?.querySelector('canvas') as HTMLCanvasElement | null
    if (!canvas?.captureStream || typeof MediaRecorder === 'undefined') {
      setFlythroughMessage('Browser recording is not available here; use Server MP4.')
      return
    }
    const mimeCandidates = [
      'video/mp4;codecs=h264',
      'video/mp4',
      'video/webm;codecs=vp9',
      'video/webm',
    ]
    const mimeType = mimeCandidates.find((mime) => MediaRecorder.isTypeSupported(mime)) ?? ''
    const extension = mimeType.includes('mp4') ? 'mp4' : 'webm'
    const stream = canvas.captureStream(30)
    const chunks: BlobPart[] = []
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
    recorderRef.current = recorder
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data)
    }
    recorder.onstop = () => {
      downloadBlob(new Blob(chunks, { type: mimeType || 'video/webm' }), `flythrough_${reconstructionId}.${extension}`)
      stream.getTracks().forEach((track) => track.stop())
      if (recorderRef.current === recorder) recorderRef.current = null
      setRecording(false)
      setFlythroughMessage(`Downloaded ${extension.toUpperCase()} flythrough.`)
    }
    setRecording(true)
    setFlythroughMessage('Recording browser flythrough…')
    recorder.start()
    await previewFlythrough()
    if (recorderRef.current === recorder && recorder.state !== 'inactive') {
      recorder.stop()
    }
  }

  function enterPresentation() {
    if (flythroughKeyframes.length < 2) {
      setFlythroughMessage('Add at least two keyframes to present.')
      return
    }
    presentationStateRef.current = {
      segment: 0,
      elapsedInSegment: 0,
      paused: false,
      speed: presentationStateRef.current.speed || 1,
    }
    activeCalloutIdRef.current = null
    onEnterPresentation()
  }

  function jumpToKeyframe(direction: 1 | -1) {
    const state = presentationStateRef.current
    state.segment = stepKeyframeIndex(state.segment, direction, flythroughKeyframes.length)
    state.elapsedInSegment = 0
    state.paused = false
  }

  // Presentation playback — plays the same keyframe path as the flythrough
  // preview (interpolateKeyframes/scaledSegmentDurationMs from
  // presentationMode.ts), but supports pause/resume, adjustable speed, and
  // proximity-triggered annotation callouts. Mutable playback state lives in
  // presentationStateRef so keyboard/UI controls can steer it without
  // restarting this effect.
  useEffect(() => {
    if (!presenting) return
    const viewer = viewerRef.current
    if (!viewer || flythroughKeyframes.length < 2) {
      onExitPresentation()
      return
    }
    const { camera, controls } = viewer

    let lastFrameTime: number | null = null

    function frame(now: number) {
      const state = presentationStateRef.current
      if (lastFrameTime === null) lastFrameTime = now
      const delta = now - lastFrameTime
      lastFrameTime = now
      if (!state.paused) state.elapsedInSegment += delta

      const current = flythroughKeyframes[state.segment]
      const next = flythroughKeyframes[state.segment + 1]

      if (current && next) {
        const durationMs = scaledSegmentDurationMs(next.duration_s, state.speed)
        const t = Math.min(1, state.elapsedInSegment / durationMs)
        const ease = smoothstep(t)
        const { position, target } = interpolateKeyframes(current, next, ease)
        camera.position.set(position[0], position[1], position[2])
        if (controls?.target?.set) controls.target.set(target[0], target[1], target[2])
        controls?.update?.()

        if (t >= 1) {
          const advanced = stepKeyframeIndex(state.segment, 1, flythroughKeyframes.length)
          if (advanced === state.segment) {
            state.paused = true
          } else {
            state.segment = advanced
            state.elapsedInSegment = 0
          }
        }
      } else if (current) {
        camera.position.set(current.position[0], current.position[1], current.position[2])
        if (controls?.target?.set) controls.target.set(current.target[0], current.target[1], current.target[2])
        controls?.update?.()
        state.paused = true
      }

      const cameraPos: [number, number, number] = [camera.position.x, camera.position.y, camera.position.z]
      const callout = selectNarrationCallout(
        cameraPos,
        calloutPoints,
        activeCalloutIdRef.current,
        NARRATION_ENTER_RADIUS_M,
      )
      activeCalloutIdRef.current = callout?.id ?? null

      setPresentationDisplay({
        keyframeIndex: state.segment,
        paused: state.paused,
        speed: state.speed,
        callout: callout ? { id: callout.id, label: callout.label, color: callout.color } : null,
      })

      presentationRafRef.current = window.requestAnimationFrame(frame)
    }

    presentationRafRef.current = window.requestAnimationFrame(frame)
    return () => {
      if (presentationRafRef.current !== null) {
        window.cancelAnimationFrame(presentationRafRef.current)
        presentationRafRef.current = null
      }
    }
  }, [presenting, flythroughKeyframes, calloutPoints, onExitPresentation])

  // Keyboard controls for presentation mode: space = pause/resume,
  // arrows = prev/next keyframe, Esc = exit.
  useEffect(() => {
    if (!presenting) return

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault()
        presentationStateRef.current.paused = !presentationStateRef.current.paused
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        jumpToKeyframe(1)
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        jumpToKeyframe(-1)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        onExitPresentation()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- jumpToKeyframe is new every render but reads only refs and the keyframe count listed here
  }, [presenting, flythroughKeyframes.length, onExitPresentation])

  // Viewer init
  useEffect(() => {
    if (!containerRef.current) return
    const splatUrl = apiUrl(`/reconstruction/${reconstructionId}/splat?lod=preview`)
    const dispose = mountPlyViewer(containerRef.current, splatUrl, {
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
      cleanupFlythroughRecording({ rafRef, recorderRef })
      if (presentationRafRef.current !== null) {
        window.cancelAnimationFrame(presentationRafRef.current)
        presentationRafRef.current = null
      }
      setRecording(false)
      dispose()
      viewerRef.current = null
    }
  }, [reconstructionId])

  // Sync 3D camera → Leaflet via syncedViewport.
  // Only while the split pane is up: nothing consumes the synced viewport
  // otherwise, and OrbitControls fires `change` at pointer-move rate (#664).
  useEffect(() => {
    if (!splitPaneActive || !viewerReady || !geoTransform) return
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
    return () => {
      if (frame !== null) cancelAnimationFrame(frame)
      controls.removeEventListener('change', onCameraChange)
    }
  }, [splitPaneActive, viewerReady, geoTransform])

  // While a tool is active a click places a point, so it must not also move the camera:
  // every corner would be placed in a different view.
  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer || !viewerReady || activeTool === 'none') return
    setClickToFocus(viewer, false)
    return () => setClickToFocus(viewer, true)
  }, [activeTool, viewerReady])

  // Points are stored in click order after an async ray cast. Closing waits for them,
  // and a cast that outlives its drawing is dropped.
  const pendingCasts = useRef<Promise<void>>(Promise.resolve())
  const castRun = useRef(0)
  const lastClickFailed = useRef(false)
  const [clicks, setClicks] = useState<ClickProgress>({ drawing, placing: 0, note: null })
  function dropPendingCasts() {
    castRun.current += 1
    pendingCasts.current = Promise.resolve()
  }
  useEffect(() => () => {
    dropPendingCasts()
    lastClickFailed.current = false
  }, [activeTool, drawing])

  // The browser also fires `click` after a drag that orbits the view.
  const dragged = useRef(false)
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    let down: { x: number; y: number } | null = null
    function onDown(e: PointerEvent) {
      down = { x: e.clientX, y: e.clientY }
      dragged.current = false
    }
    function onMove(e: PointerEvent) {
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > CLICK_SLOP_PX) {
        dragged.current = true
      }
    }
    function onUp() {
      down = null
    }
    container.addEventListener('pointerdown', onDown)
    container.addEventListener('pointermove', onMove)
    container.addEventListener('pointerup', onUp)
    return () => {
      container.removeEventListener('pointerdown', onDown)
      container.removeEventListener('pointermove', onMove)
      container.removeEventListener('pointerup', onUp)
    }
  }, [])

  // Canvas click handler for all tools
  useEffect(() => {
    const container = containerRef.current
    if (!container || !viewerReady) return

    const measureTools: ActiveTool[] = ['measure-dist', 'measure-area', 'measure-profile', 'measure-volume']
    const isMeasure = measureTools.includes(activeTool)
    const isAnnotate = activeTool === 'annotate'

    if ((!isAnnotate && !isMeasure) || !locateClick) {
      container.style.cursor = ''
      return
    }

    container.style.cursor = 'crosshair'

    function whenCast(action: () => void) {
      const run = castRun.current
      pendingCasts.current = pendingCasts.current.then(() => {
        if (run === castRun.current) action()
      })
    }

    function settleClick(note: ClickProgress['note']) {
      setClicks((c) => ({ drawing, placing: c.placing - 1, note }))
    }

    function place(hit: RayCastResult) {
      const gps = geoTransform ? worldToGps(hit.worldPos, geoTransform) : null
      settleClick(gps && { kind: 'placed', text: `Point placed at a height of ${gps.alt.toFixed(1)} m.` })
      if (isAnnotate) setPendingAnnotation(hit)
      else onMeasurePoint({ worldPos: hit.worldPos, gps })
    }

    // An outline must not close over a missing corner, so the clicks made after a failed
    // one are dropped with it, including the double-click that ends the drawing.
    function fail(error: unknown) {
      dropPendingCasts()
      lastClickFailed.current = true
      const reason = error instanceof Error ? error.message : 'Could not place that point.'
      setClicks((c) => ({
        drawing,
        placing: 0,
        note: {
          kind: 'error',
          text: c.placing > 1 ? `${reason} The clicks after it were dropped too.` : reason,
        },
      }))
    }

    function handleClick(e: MouseEvent) {
      if (dragged.current) return
      // The second click of a double-click would repeat the point the first one placed.
      if (isMeasure && e.detail > 1) return
      lastClickFailed.current = false
      setClicks((c) => ({
        drawing, placing: (c.drawing === drawing ? c.placing : 0) + 1, note: null,
      }))
      let settle = () => settleClick(null)
      const cast = castRay(e).then(
        (hit) => { if (hit) settle = () => place(hit) },
        (error: unknown) => { settle = () => fail(error) },
      )
      const run = castRun.current
      pendingCasts.current = pendingCasts.current
        .then(() => cast)
        .then(() => { if (run === castRun.current) settle() })
    }

    function handleDblClick(e: MouseEvent) {
      e.preventDefault()
      if (dragged.current || lastClickFailed.current) return
      if (activeTool === 'measure-area' || activeTool === 'measure-profile' || activeTool === 'measure-volume') {
        whenCast(onMeasureClose)
      }
    }

    container.addEventListener('click', handleClick)
    container.addEventListener('dblclick', handleDblClick)
    return () => {
      container.removeEventListener('click', handleClick)
      container.removeEventListener('dblclick', handleDblClick)
      container.style.cursor = ''
    }
  }, [activeTool, viewerReady, castRay, geoTransform, onMeasurePoint, onMeasureClose, locateClick, drawing])

  // Coverage gap meshes
  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer?.threeScene) return
    if (!coverageGaps || !showCoverageGaps || coverageGaps.length === 0) return

    let remove: (() => void) | null = null
    let cancelled = false
    void import('three').then((THREE) => {
      if (cancelled) return
      const group = new THREE.Group()
      const matrix = new THREE.Matrix4()
      for (const level of new Set(coverageGaps.map((cell) => cell.level))) {
        const cells = coverageGaps.filter((cell) => cell.level === level)
        const mat = new THREE.MeshBasicMaterial({
          color: GAP_COLORS[level] ?? 0xffffff,
          transparent: true,
          opacity: GAP_OPACITY[level] ?? 0.35,
          depthWrite: false,
        })
        const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), mat, cells.length)
        cells.forEach(({ x, y, z, size }, i) => {
          // The cell's x, y, z are its lowest corner; a box is placed by its centre.
          matrix.makeScale(size, size, size).setPosition(x + size / 2, y + size / 2, z + size / 2)
          mesh.setMatrixAt(i, matrix)
        })
        group.add(mesh)
      }
      remove = addOverlay(viewer, group)
    })

    return () => {
      cancelled = true
      remove?.()
    }
  }, [coverageGaps, showCoverageGaps, viewerReady])


  // Semantic overlay point groups
  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer?.threeScene) return
    if (!semanticOverlay || !showSemanticOverlay || semanticOverlay.points.length === 0) return
    let remove: (() => void) | null = null
    let cancelled = false
    void import('three').then((THREE) => {
      if (cancelled) return
      const group = new THREE.Group()
      for (const [classIndex, className] of SEMANTIC_CLASS_NAMES.entries()) {
        if (!visibleSemanticClasses.has(classIndex)) continue
        const points = semanticOverlay.points.filter((pt) => pt.label === classIndex)
        if (points.length === 0) continue
        const positions = new Float32Array(points.length * 3)
        points.forEach((pt, idx) => {
          positions[idx * 3] = pt.x
          positions[idx * 3 + 1] = pt.y
          positions[idx * 3 + 2] = pt.z
        })
        const geo = new THREE.BufferGeometry()
        geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
        const mat = new THREE.PointsMaterial({
          color: SEMANTIC_CLASS_COLORS[className],
          size: 0.05,
          transparent: true,
          opacity: 0.88,
          depthWrite: false,
        })
        const cloud = new THREE.Points(geo, mat)
        group.add(cloud)
      }
      remove = addOverlay(viewer, group)
    })
    return () => {
      cancelled = true
      remove?.()
    }
  }, [semanticOverlay, showSemanticOverlay, visibleSemanticClasses, viewerReady])

  // Annotation sprites
  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer?.threeScene) return
    if (!annotations.length || !geoTransform) return

    let remove: (() => void) | null = null
    let cancelled = false
    void import('three').then(async (THREE) => {
      if (cancelled) return
      const group = new THREE.Group()

      for (const ann of annotations) {
        const wp = gpsToWorld({ lat: ann.lat, lon: ann.lon, alt: ann.alt_m }, geoTransform)
        if (!wp) continue

        // Draw label on a canvas texture
        const canvas = document.createElement('canvas')
        canvas.width = 256
        canvas.height = 64
        const ctx = canvas.getContext('2d')!
        ctx.fillStyle = ann.color
        ctx.roundRect(4, 4, canvas.width - 8, canvas.height - 8, 8)
        ctx.fill()
        ctx.fillStyle = '#ffffff'
        ctx.font = 'bold 24px sans-serif'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(ann.label, canvas.width / 2, canvas.height / 2)

        const texture = new THREE.CanvasTexture(canvas)
        const mat = new THREE.SpriteMaterial({ map: texture, depthTest: false })
        const sprite = new THREE.Sprite(mat)
        sprite.position.set(wp.x, wp.y, wp.z)
        sprite.scale.set(0.5, 0.125, 1)
        group.add(sprite)
      }

      remove = addOverlay(viewer, group)
    })

    return () => {
      cancelled = true
      remove?.()
    }
  }, [annotations, geoTransform, viewerReady])

  const clickNote = activeTool === 'none' || clicks.drawing !== drawing
    ? null
    : clicks.placing > 0
      ? { kind: 'placing', text: clicks.placing === 1 ? 'Placing the point…' : `Placing ${clicks.placing} points…` }
      : clicks.note

  if (error) {
    return (
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
        <p style={{ color: 'var(--scene-danger)', fontSize: 13 }}>Viewer error: {error}</p>
        <a
          href={apiUrl(`/reconstruction/${reconstructionId}/splat?lod=full`)}
          download={`splat_${reconstructionId}.ply`}
          style={{ color: 'var(--scene-accent)', fontSize: 13 }}
        >
          Download .ply instead
        </a>
      </div>
    )
  }

  return (
    <div style={{ position: 'relative', flex: 1 }}>
      <AnimatePresence>
        {loading && (
          <motion.div
            initial={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.28, ease: easeOut }}
            style={{
              position: 'absolute', inset: 0, zIndex: 10,
              background: 'var(--surface)',
              display: 'flex', flexDirection: 'column',
              alignItems: 'center', justifyContent: 'center', gap: 14, padding: 24,
            }}
          >
            <Skeleton width="70%" height={260} radius="var(--radius-lg)" style={{ maxWidth: 560 }} />
            <span style={{ color: 'var(--text-muted)', fontSize: 13 }}>Loading splat…</span>
          </motion.div>
        )}
      </AnimatePresence>
      <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
      {clickNote && (
        <p
          role={clickNote.kind === 'error' ? 'alert' : 'status'}
          style={{
            position: 'absolute', left: 12, top: 12, zIndex: 20, margin: 0, maxWidth: 320,
            padding: '6px 10px', borderRadius: 'var(--radius-md)', pointerEvents: 'none',
            background: 'var(--scene-panel)', border: '1px solid var(--scene-border)',
            color: clickNote.kind === 'error' ? 'var(--scene-danger)' : 'var(--scene-text-soft)', fontSize: 11,
          }}
        >
          {clickNote.text}
        </p>
      )}
      {viewerReady && !presenting && (
        <FlythroughControls
          reconstructionId={reconstructionId}
          keyframeCount={flythroughKeyframes.length}
          recording={recording}
          message={flythroughMessage}
          status={flythroughStatus}
          onAddKeyframe={captureCurrentKeyframe}
          onPreview={() => {
            void previewFlythrough().then(() => setFlythroughMessage('Preview complete.'))
          }}
          onRecord={() => { void recordFlythrough() }}
          onServerRender={() => renderVideo.mutate(flythroughKeyframes)}
          onPresent={enterPresentation}
        />
      )}
      {viewerReady && presenting && (
        <PresentationOverlay
          keyframeIndex={presentationDisplay.keyframeIndex}
          keyframeCount={flythroughKeyframes.length}
          paused={presentationDisplay.paused}
          speed={presentationDisplay.speed}
          callout={presentationDisplay.callout}
          onTogglePause={() => {
            presentationStateRef.current.paused = !presentationStateRef.current.paused
          }}
          onPrev={() => jumpToKeyframe(-1)}
          onNext={() => jumpToKeyframe(1)}
          onSpeedChange={(direction) => {
            presentationStateRef.current.speed = cycleSpeed(presentationStateRef.current.speed, direction)
          }}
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
            setPendingAnnotation(null)
          }}
          onCancel={() => setPendingAnnotation(null)}
        />
      )}
    </div>
  )
}
