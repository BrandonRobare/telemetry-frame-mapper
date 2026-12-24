import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { GeoTransform } from '../../types/api'
import { surfaceMeasurementGate } from './measurementMath'
import type { ProfileSample, VolumeResult } from './measurementMath'
import { measureDrawing } from './measureDrawing'
import type { DrawnMeasurement, MeasureMode } from './measureDrawing'
import type { SavedMeasurement } from './SavedMeasurements'
import {
  fetchSurfaceHeights, measureProfile, measureVolume, pickSurfacePoint, prefetchedSampler,
} from './surfaceHeights'
import type { ActiveTool, MeasurePoint } from './types'
import { groundPlane, pointOnPlane } from './useViewerCoords'
import type { LocatePoint } from './useViewerCoords'

/** The tool in use and what has been drawn with it, for one reconstruction. */
export function useDrawing({ activeId, geoTransform, geoPending, detailsPending, hasSplat }: {
  activeId: number | null
  geoTransform: GeoTransform | undefined
  geoPending: boolean
  detailsPending: boolean
  hasSplat: boolean
}) {
  const [activeTool, setActiveTool] = useState<ActiveTool>('none')
  const [measurePoints, setMeasurePoints] = useState<MeasurePoint[]>([])
  const [measureMode, setMeasureMode] = useState<MeasureMode | null>(null)
  const [profileSamples, setProfileSamples] = useState<ProfileSample[]>([])
  const [volumeResult, setVolumeResult] = useState<VolumeResult | null>(null)
  const [surfaceRun, setSurfaceRun] = useState<{ kind: 'loading' | 'error'; text: string } | null>(null)
  // Bumped whenever the drawing or reconstruction changes; a measurement that comes
  // back under an older number is dropped.
  const surfaceRunId = useRef(0)
  const [drawing, setDrawing] = useState(0)
  const [measured, setMeasured] = useState<{ points: MeasurePoint[]; result: DrawnMeasurement | null } | null>(null)
  // The drawing that is already in the list, so it is not offered for saving again.
  const [savedDrawing, setSavedDrawing] = useState<number | null>(null)
  const [focus, setFocus] = useState<{ x: number; y: number; z: number } | null>(null)

  // Finished: the tool has closed itself. A saved one that is shown again is not new.
  const finished = activeTool === 'none' && measureMode !== null
  useEffect(() => {
    if (!finished) return
    let cancelled = false
    void measureDrawing(measurePoints, measureMode).then((result) => {
      if (!cancelled) setMeasured({ points: measurePoints, result })
    })
    return () => { cancelled = true }
  }, [finished, measurePoints, measureMode])
  const drawn = finished && measured?.points === measurePoints ? measured.result : null
  const onPlane = measurePoints.some((point) => point.worldPos.onPlane)
  const announcement = drawn
    ? `${drawn.kind === 'distance' ? 'Distance' : 'Area'}: ${drawn.value.toFixed(1)} ${drawn.unit} horizontal.`
    : profileSamples.length ? 'Elevation profile ready.' : volumeResult ? 'Volume ready.' : null
  // Heights are fetched per drawing, so until then the sampler holds no points.
  const surfaceGate = surfaceMeasurementGate(
    hasSplat ? prefetchedSampler([], []) : null,
    geoTransform,
  )
  const toolActive = activeTool !== 'none'
  // Without a surface these would save or report a made-up height.
  const toolNeedsHeight = toolActive && activeTool !== 'measure-dist' && activeTool !== 'measure-area'
  const frameLoading = detailsPending || geoPending
  // Reads the splat before the first click needs it, and says so when it cannot be read.
  const surfaceBase = useQuery({
    queryKey: ['surface-heights', activeId, 'median'],
    queryFn: () => fetchSurfaceHeights(activeId!, []),
    enabled: activeId !== null && toolActive && surfaceGate.available,
    retry: false,
  })
  const clicksOnPlane = !frameLoading &&
    (!surfaceGate.available || (surfaceBase.isError && !toolNeedsHeight))
  const surfaceReady = !frameLoading && surfaceBase.isSuccess
  const locateClick = useMemo<LocatePoint | null>(() => {
    if (clicksOnPlane) {
      const plane = groundPlane(geoTransform)
      // Marked: a height on the plane is made up, so the drawing is not offered for saving.
      return (ray) => ({ ...pointOnPlane(ray, plane), onPlane: true })
    }
    return activeId !== null && surfaceReady ? (ray) => pickSurfacePoint(activeId, ray) : null
  }, [clicksOnPlane, activeId, geoTransform, surfaceReady])
  const surfaceStatus = surfaceRun ?? (!toolActive
    ? null
    : clicksOnPlane
      ? {
          kind: 'error' as const,
          text: `${surfaceBase.error ? `${surfaceBase.error.message}. ` : ''}` +
            'Clicks land on a flat plane at height 0 m instead of ' +
            'on the ground, so positions, distances and areas can be wrong.',
        }
      : surfaceBase.isError
        ? { kind: 'error' as const, text: surfaceBase.error.message }
        : !locateClick
          ? { kind: 'loading' as const, text: 'Reading surface heights…' }
          : {
              kind: 'ready' as const,
              text: 'Clicks land on the reconstructed surface. Close to an edge, check the height ' +
                'shown for the point: it can land on what is behind.',
            })

  // Reset tool and measurements when switching reconstructions
  useEffect(() => {
    surfaceRunId.current += 1
    queueMicrotask(() => {
      setSurfaceRun(null)
      setActiveTool('none')
      setMeasurePoints([])
      setMeasureMode(null)
      setProfileSamples([])
      setVolumeResult(null)
      setFocus(null)
      setSavedDrawing(null)
    })
  }, [activeId])

  // Two clicks can resolve before a re-render, both through the same stale
  // handler, so the next list is built from a ref that is updated immediately.
  const measurePointsRef = useRef(measurePoints)
  useLayoutEffect(() => {
    measurePointsRef.current = measurePoints
  }, [measurePoints])

  function handleMeasurePoint(pt: MeasurePoint) {
    let next = [...measurePointsRef.current, pt]
    if (activeTool === 'measure-dist' && next.length >= 2) {
      next = next.slice(0, 2)
      setMeasureMode('measure-dist')
      setActiveTool('none')
    }
    measurePointsRef.current = next
    setMeasurePoints(next)
    if (activeTool === 'measure-area') setMeasureMode('measure-area')
    if (activeTool === 'measure-profile') setMeasureMode('measure-profile')
    if (activeTool === 'measure-volume') setMeasureMode('measure-volume')
  }

  async function runSurfaceMeasurement(measure: () => Promise<() => void>) {
    const run = ++surfaceRunId.current
    setSurfaceRun({ kind: 'loading', text: 'Reading surface heights…' })
    try {
      const show = await measure()
      if (run !== surfaceRunId.current) return
      show()
      setSurfaceRun(null)
    } catch (error) {
      if (run !== surfaceRunId.current) return
      setSurfaceRun({
        kind: 'error',
        text: error instanceof Error ? error.message : 'Could not read surface heights.',
      })
    }
  }

  function handleMeasureClose() {
    // Without a surface the toolbar keeps profile and volume disabled.
    if (surfaceGate.available && activeId !== null) {
      const { geo } = surfaceGate
      const outline = measurePointsRef.current.map((p) => p.worldPos)
      if (activeTool === 'measure-profile' && outline.length >= 2) {
        void runSurfaceMeasurement(async () => {
          const samples = await measureProfile(activeId, outline, geo)
          return () => setProfileSamples(samples)
        })
      }
      if (activeTool === 'measure-volume') {
        void runSurfaceMeasurement(async () => {
          const volume = await measureVolume(activeId, outline, geo)
          return () => setVolumeResult(volume)
        })
      }
    }
    setActiveTool('none')
  }

  function leaveTool() {
    handleClearMeasure()
    setActiveTool('none')
  }

  function showMeasurement({ kind, points }: SavedMeasurement) {
    leaveTool()
    const shown = points.map(({ x, y, z, lat, lon, alt }) => ({
      worldPos: { x, y, z },
      gps: lat != null && lon != null ? { lat, lon, alt: alt ?? 0 } : null,
    }))
    measurePointsRef.current = shown
    setMeasurePoints(shown)
    setMeasureMode(kind === 'distance' ? 'measure-dist' : kind === 'area' ? 'measure-area' : null)
    setSavedDrawing(drawing + 1)
    const mean = (axis: 'x' | 'y' | 'z') => points.reduce((sum, p) => sum + p[axis], 0) / points.length
    setFocus({ x: mean('x'), y: mean('y'), z: mean('z') })
  }

  function handleClearMeasure() {
    surfaceRunId.current += 1
    setDrawing((n) => n + 1)
    setSurfaceRun(null)
    measurePointsRef.current = []
    setMeasurePoints([])
    setMeasureMode(null)
    setProfileSamples([])
    setVolumeResult(null)
  }

  return {
    activeTool, setActiveTool, measurePoints, measureMode, profileSamples, volumeResult, drawing,
    unsaved: savedDrawing === drawing || onPlane ? null : drawn,
    onPlane: !!drawn && onPlane, setSavedDrawing, announcement,
    focus, setFocus, surfaceGate, surfaceStatus, locateClick,
    handleMeasurePoint, handleMeasureClose, handleClearMeasure, leaveTool, showMeasurement,
  }
}
