import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { isLiveReconstructionStatus } from '../../shared/api/reconstructionStatusEvents'
import { useMapStore } from '../../shared/stores/mapStore'
import EmptyState from '../../shared/components/EmptyState'
import { useToast } from '../../shared/hooks/useToast'
import type { SemanticStatus } from '../../types/api'
import { geoOriginLatLon, groundPlane, pointOnPlane } from './useViewerCoords'
import type { LocatePoint } from './useViewerCoords'
import MiniLeafletPane from './MiniLeafletPane'
import { resolveActiveJobId } from './activeJob'
import { surfaceMeasurementGate } from './measurementMath'
import {
  fetchSurfaceHeights, measureProfile, measureVolume, pickSurfacePoint, prefetchedSampler,
} from './surfaceHeights'
import type { ProfileSample } from './measurementMath'
import type { VolumeResult } from './measurementMath'
import {
  useAllJobsForSession, useAnnotations, useCoverageGaps, useGeoTransform, useReconstructionDetails,
  useSemanticOverlay, useSemanticStatus, useSemanticSummary, useSystemResources,
} from './queries'
import type { ActiveTool, MeasurePoint } from './types'
import SplatCanvas from './SplatCanvas'
import SplatSidebar from './SplatSidebar'


// ---------------------------------------------------------------------------
// Main tab
// ---------------------------------------------------------------------------

export default function SplatViewerTab() {
  const {
    selectedSessionId, targetSessionId, setTargetSessionId, targetReconstructionId,
    setTargetReconstructionId, splitPaneActive, toggleSplitPane, setRequestedTab,
  } = useMapStore()
  const { data: allJobs, isLoading } = useAllJobsForSession(selectedSessionId)
  const [selectedJobId, setSelectedJobId] = useState<number | null>(null)
  const [showCoverageGaps, setShowCoverageGaps] = useState(false)
  const [showSemanticOverlay, setShowSemanticOverlay] = useState(false)
  const [visibleSemanticClasses, setVisibleSemanticClasses] = useState<Set<number>>(
    () => new Set([0, 1, 2, 3, 4, 5]),
  )
  const [activeTool, setActiveTool] = useState<ActiveTool>('none')
  const [measurePoints, setMeasurePoints] = useState<MeasurePoint[]>([])
  const [measureMode, setMeasureMode] = useState<'measure-dist' | 'measure-area' | 'measure-profile' | 'measure-volume' | null>(null)
  const [profileSamples, setProfileSamples] = useState<ProfileSample[]>([])
  const [volumeResult, setVolumeResult] = useState<VolumeResult | null>(null)
  const [surfaceRun, setSurfaceRun] = useState<{ kind: 'loading' | 'error'; text: string } | null>(null)
  // Bumped whenever the drawing or reconstruction changes; a measurement that comes
  // back under an older number is dropped.
  const surfaceRunId = useRef(0)
  const [drawing, setDrawing] = useState(0)
  const [presenting, setPresenting] = useState(false)

  const jobs = allJobs ?? []
  const running = jobs.filter((j) => isLiveReconstructionStatus(j.status))
  const completed = jobs.filter((j) => j.status === 'complete')
  const activeId = resolveActiveJobId(selectedJobId, jobs, selectedSessionId)
  const { data: reconstructionDetails, isPending: detailsPending } = useReconstructionDetails(activeId)
  const { data: geoTransform, isPending: geoPending } = useGeoTransform(activeId)
  const selectedJobComplete = completed.some((j) => j.id === activeId)
  const { data: coverageGaps, isFetching: gapsFetching } = useCoverageGaps(
    activeId,
    selectedJobComplete ?? false,
  )
  const { data: annotations = [] } = useAnnotations(activeId)
  const { data: systemResources } = useSystemResources()
  const { data: semanticStatus } = useSemanticStatus(activeId)
  const { data: semanticSummary } = useSemanticSummary(activeId, showSemanticOverlay)
  const { data: semanticOverlay } = useSemanticOverlay(activeId, showSemanticOverlay)
  const queryClient = useQueryClient()
  const { addToast } = useToast()
  const semanticWorkflow = systemResources?.workflows.find((workflow) => workflow.key === 'semantic_labeling')
  const splitPaneCenter = useMemo(() => {
    const origin = geoOriginLatLon(geoTransform)
    return origin ? ([origin.lat, origin.lon] as [number, number]) : null
  }, [geoTransform])
  const semanticMutation = useMutation({
    mutationFn: () => post<SemanticStatus>(`/reconstruction/${activeId!}/semantic-labels`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['semantic-status', activeId] })
    },
    onError: (err: Error) => addToast(err.message || 'Semantic labeling failed to start', 'error'),
  })

  const geoAvailable = !!geoTransform && geoTransform.utm_zone !== 'unknown'
  // Heights are fetched per drawing, so until then the sampler holds no points.
  const surfaceGate = surfaceMeasurementGate(
    reconstructionDetails?.splat_path ? prefetchedSampler([], []) : null,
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
      return (ray) => pointOnPlane(ray, plane)
    }
    return activeId !== null && surfaceReady ? (ray) => pickSurfacePoint(activeId, ray) : null
  }, [clicksOnPlane, activeId, geoTransform, surfaceReady])
  const surfaceStatus = surfaceRun ?? (!toolActive
    ? null
    : clicksOnPlane
      ? {
          kind: 'error' as const,
          text: `${surfaceBase.error ? `${surfaceBase.error.message}. ` : ''}` +
            `Clicks land on a flat plane at ${geoAvailable ? 'height 0 m' : 'scene Y = 0'} instead of ` +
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

  useEffect(() => {
    if (targetReconstructionId == null) return
    const match = (allJobs ?? []).find((job) => job.id === targetReconstructionId)
    if (match) {
      queueMicrotask(() => {
        setSelectedJobId(match.id)
        setTargetReconstructionId(null)
      })
    }
  }, [targetReconstructionId, allJobs, setTargetReconstructionId])

  useEffect(() => {
    if (targetSessionId == null) return
    const completedJobs = (allJobs ?? []).filter((j) => j.status === 'complete')
    const match = [...completedJobs]
      .sort((a, b) => b.id - a.id)
      .find((j) => j.session_id === targetSessionId)
    if (match) {
      queueMicrotask(() => {
        setSelectedJobId(match.id)
        setTargetSessionId(null)
      })
    }
  }, [targetSessionId, allJobs, setTargetSessionId])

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
      setShowSemanticOverlay(false)
      setVisibleSemanticClasses(new Set([0, 1, 2, 3, 4, 5]))
      setPresenting(false)
    })
  }, [activeId])

  function enterPresentationMode() {
    // Presentation mode is a clean, chrome-free view of the flythrough — drop
    // out of any editing tool first so annotate/measure clicks don't fire
    // underneath it.
    setActiveTool('none')
    handleClearMeasure()
    setPresenting(true)
  }

  function exitPresentationMode() {
    setPresenting(false)
  }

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

  if (selectedSessionId === null) {
    return (
      <EmptyState
        title="No session selected"
        description="Choose a session with a completed reconstruction to explore it in 3D."
        actionLabel="Open Overview"
        onAction={() => setRequestedTab('overview')}
      />
    )
  }

  if (isLoading) {
    return (
      <div className="flex-1 flex items-center justify-center" style={{ color: 'var(--text-muted)' }}>
        <h1 className="sr-only">Splat Viewer</h1>
        Loading…
      </div>
    )
  }

  if (running.length === 0 && completed.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center" style={{ color: 'var(--text-muted)' }}>
        <h1 className="sr-only">Splat Viewer</h1>
        No reconstructions for this session. Start one in the Reconstruct tab.
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
      <h1 className="sr-only">Splat Viewer</h1>
      {/* Sidebar — hidden in presentation mode for a clean, chrome-free view */}
      {!presenting && (
        <SplatSidebar
          running={running}
          completed={completed}
          activeId={activeId}
          setSelectedJobId={setSelectedJobId}
          reconstructionDetails={reconstructionDetails}
          selectedJobComplete={selectedJobComplete}
          activeTool={activeTool}
          onToolChange={(tool) => {
            // Every tool starts a new drawing; points must not carry over between them.
            handleClearMeasure()
            setActiveTool(tool)
          }}
          geoAvailable={geoAvailable}
          hasMeasurePoints={measurePoints.length > 0}
          onClearMeasure={handleClearMeasure}
          surfaceToolsUnavailableReason={surfaceGate.available ? null : surfaceGate.reason}
          surfaceStatus={surfaceStatus}
          splitPaneActive={splitPaneActive}
          toggleSplitPane={toggleSplitPane}
          showCoverageGaps={showCoverageGaps}
          setShowCoverageGaps={setShowCoverageGaps}
          gapsFetching={gapsFetching}
          coverageGaps={coverageGaps}
          semanticStatus={semanticStatus}
          semanticSummary={semanticSummary}
          semanticWorkflow={semanticWorkflow}
          semanticPending={semanticMutation.isPending}
          onComputeSemantics={() => semanticMutation.mutate()}
          showSemanticOverlay={showSemanticOverlay}
          setShowSemanticOverlay={setShowSemanticOverlay}
          visibleSemanticClasses={visibleSemanticClasses}
          setVisibleSemanticClasses={setVisibleSemanticClasses}
          annotations={annotations}
          profileSamples={profileSamples}
          volumeResult={volumeResult}
        />
      )}

      {/* Viewer */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'row', background: 'var(--scene-bg)', overflow: 'hidden' }}>
        {splitPaneActive && !presenting && activeId !== null && (
          <MiniLeafletPane center={splitPaneCenter} />
        )}
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
          {activeId !== null ? (
            <SplatCanvas
              key={activeId}
              reconstructionId={activeId}
              coverageGaps={coverageGaps ?? null}
              showCoverageGaps={showCoverageGaps}
              semanticOverlay={semanticOverlay ?? null}
              visibleSemanticClasses={visibleSemanticClasses}
              showSemanticOverlay={showSemanticOverlay}
              activeTool={activeTool}
              geoTransform={geoTransform}
              annotations={annotations}
              onAnnotationCreated={() => setActiveTool('none')}
              measurePoints={measurePoints}
              measureMode={measureMode}
              onMeasurePoint={handleMeasurePoint}
              onMeasureClose={handleMeasureClose}
              drawing={drawing}
              locateClick={locateClick}
              presenting={presenting}
              onEnterPresentation={enterPresentationMode}
              onExitPresentation={exitPresentationMode}
            />
          ) : (
            <div className="flex-1 flex items-center justify-center" style={{ color: 'var(--scene-text-muted)' }}>
              {running.length > 0 ? 'Reconstruction in progress…' : 'Select a reconstruction'}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
