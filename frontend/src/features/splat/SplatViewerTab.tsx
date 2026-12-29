import ReadError from '../../shared/components/ReadError'
import { useCallback, useEffect, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, post } from '../../shared/api/client'
import { isLiveReconstructionStatus } from '../../shared/api/reconstructionStatusEvents'
import { useMapStore } from '../../shared/stores/mapStore'
import { Button } from '../../shared/components/Button'
import EmptyState from '../../shared/components/EmptyState'
import { useToast } from '../../shared/hooks/useToast'
import type { SemanticStatus } from '../../types/api'
import { gpsToWorld, metresPerSceneUnit } from './useViewerCoords'
import { ALIGNMENT_ONLY_MESSAGE, hasScene } from '../../shared/pipeline/stages'
import { resolveActiveJobId } from './activeJob'
import {
  useAllJobsForSession, useAnnotations, useCoverageGaps, useGeoTransform, useReconstructionDetails,
  useSemanticOverlay, useSemanticStatus, useSemanticSummary, useSystemResources,
} from './queries'
import { useDrawing } from './useDrawing'
import SplatCanvas from './SplatCanvas'
import SplatSidebar from './SplatSidebar'
import SavedMeasurements from './SavedMeasurements'
import SceneNotice from './SceneNotice'
import TrainingStill from './TrainingStill'
import { useTrainingHold } from './useTrainingHold'


// ---------------------------------------------------------------------------
// Main tab
// ---------------------------------------------------------------------------

export default function SplatViewerTab({ visible = true, followMap = false }: {
  visible?: boolean
  followMap?: boolean
}) {
  // Per field: the map beside the scene writes to this store on every camera move (#664).
  const selectedSessionId = useMapStore((s) => s.selectedSessionId)
  const targetSessionId = useMapStore((s) => s.targetSessionId)
  const setTargetSessionId = useMapStore((s) => s.setTargetSessionId)
  const targetReconstructionId = useMapStore((s) => s.targetReconstructionId)
  const setTargetReconstructionId = useMapStore((s) => s.setTargetReconstructionId)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const { data: allJobs, isLoading, isLoadingError } = useAllJobsForSession(selectedSessionId)
  const [selectedJobId, setSelectedJobId] = useState<number | null>(null)
  const [showCoverageGaps, setShowCoverageGaps] = useState(false)
  const [showSemanticOverlay, setShowSemanticOverlay] = useState(false)
  const [visibleSemanticClasses, setVisibleSemanticClasses] = useState<Set<number>>(
    () => new Set([0, 1, 2, 3, 4, 5]),
  )
  const [presenting, setPresenting] = useState(false)

  const jobs = allJobs ?? []
  const running = jobs.filter((j) => isLiveReconstructionStatus(j.status))
  const completed = jobs.filter(hasScene)
  const activeId = resolveActiveJobId(selectedJobId, jobs, selectedSessionId)
  const { data: reconstructionDetails, isPending: detailsPending } = useReconstructionDetails(activeId)
  const {
    data: geoTransform, isPending: geoPending, error: geoError, refetch: refetchGeo,
  } = useGeoTransform(activeId)
  const selectedJobComplete = activeId !== null
  const { data: coverageGaps, isFetching: gapsFetching } = useCoverageGaps(
    activeId,
    selectedJobComplete,
  )
  const { data: annotations = [] } = useAnnotations(activeId)
  const { data: systemResources } = useSystemResources()
  const { data: semanticStatus } = useSemanticStatus(activeId)
  const { data: semanticSummary } = useSemanticSummary(activeId, showSemanticOverlay)
  const { data: semanticOverlay } = useSemanticOverlay(activeId, showSemanticOverlay)
  const queryClient = useQueryClient()
  const { addToast } = useToast()
  const semanticWorkflow = systemResources?.workflows.find((workflow) => workflow.key === 'semantic_labeling')
  const semanticMutation = useMutation({
    mutationFn: () => post<SemanticStatus>(`/reconstruction/${activeId!}/semantic-labels`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['semantic-status', activeId] })
    },
    onError: (err: Error) => addToast(err.message || 'Semantic labeling failed to start', 'error'),
  })

  const geoAvailable = metresPerSceneUnit(geoTransform) !== null
  // 404 is the API's "this run has no geo-transform"; anything else is a failed request.
  const geoFailed = !!geoError && !(geoError instanceof ApiError && geoError.status === 404)
  const notice = activeId === null || geoPending || geoAvailable ? null : geoFailed ? 'failed' : 'missing'
  const hold = useTrainingHold(activeId)
  const {
    activeTool, setActiveTool, measurePoints, measureMode, profileSamples, volumeResult, drawing,
    unsaved, onPlane, setSavedDrawing, announcement, focus, setFocus, surfaceGate, surfaceStatus, locateClick,
    handleMeasurePoint, handleMeasureClose, handleClearMeasure, leaveTool, showMeasurement,
  } = useDrawing({
    activeId, geoTransform, geoPending, detailsPending, hasSplat: !!reconstructionDetails?.splat_path,
  })
  useEffect(() => {
    if (targetReconstructionId == null) return
    const match = (allJobs ?? []).find((job) => job.id === targetReconstructionId)
    if (match) {
      queueMicrotask(() => {
        if (hasScene(match)) setSelectedJobId(match.id)
        setTargetReconstructionId(null)
      })
    }
  }, [targetReconstructionId, allJobs, setTargetReconstructionId])

  useEffect(() => {
    if (targetSessionId == null) return
    const completedJobs = (allJobs ?? []).filter(hasScene)
    // A run already chosen stays: asking for its session must not load another scene.
    const match = completedJobs.find((j) => j.id === selectedJobId && j.session_id === targetSessionId) ??
      [...completedJobs].sort((a, b) => b.id - a.id).find((j) => j.session_id === targetSessionId)
    if (match) {
      queueMicrotask(() => {
        setSelectedJobId(match.id)
        setTargetSessionId(null)
      })
    }
  }, [targetSessionId, allJobs, selectedJobId, setTargetSessionId])

  useEffect(() => {
    queueMicrotask(() => {
      setShowSemanticOverlay(false)
      setVisibleSemanticClasses(new Set([0, 1, 2, 3, 4, 5]))
      setPresenting(false)
    })
  }, [activeId])

  function enterPresentationMode() {
    // Presentation mode is a clean, chrome-free view of the flythrough — drop
    // out of any editing tool first so annotate/measure clicks don't fire
    // underneath it.
    leaveTool()
    setPresenting(true)
  }

  const exitPresentationMode = useCallback(() => setPresenting(false), [])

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

  if (isLoadingError) return <ReadError />

  if (isLoading) {
    return (
      <div className="flex-1 flex items-center justify-center" style={{ color: 'var(--text-muted)' }}>
        <h1 className="sr-only">Scene</h1>
        Loading…
      </div>
    )
  }

  if (running.length === 0 && completed.length === 0) {
    const aligned = jobs.some((job) => job.status === 'complete')
    return (
      <>
        <h1 className="sr-only">Scene</h1>
        <EmptyState
          heading="h2"
          title="No 3D scene yet"
          description={aligned ? ALIGNMENT_ONLY_MESSAGE : 'No reconstructions for this session. Start one in Reconstruct.'}
          actionLabel={aligned ? 'Open Activity' : 'Open Reconstruct'}
          onAction={() => setRequestedTab(aligned ? 'jobs' : 'reconstruct')}
        />
      </>
    )
  }

  return (
    <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
      <h1 className="sr-only">Scene</h1>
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
          sceneHeld={hold.held}
          onShowAnnotation={geoTransform && geoAvailable && !hold.held
            ? (a) => setFocus(gpsToWorld({ lat: a.lat, lon: a.lon, alt: a.alt_m }, geoTransform))
            : undefined}
          measurements={activeId !== null && (
            <SavedMeasurements
              key={activeId}
              reconstructionId={activeId}
              drawn={unsaved}
              onPlane={onPlane}
              points={measurePoints}
              drawing={drawing}
              onSaved={setSavedDrawing}
              onShow={showMeasurement}
              offered={geoAvailable}
            />
          )}
          onToolChange={(tool) => {
            // Every tool starts a new drawing; points must not carry over between them.
            handleClearMeasure()
            setActiveTool(tool)
          }}
          geoAvailable={geoAvailable}
          placementWarning={geoTransform?.warning}
          hasMeasurePoints={measurePoints.length > 0}
          onClearMeasure={handleClearMeasure}
          surfaceToolsUnavailableReason={surfaceGate.available ? null : surfaceGate.reason}
          surfaceStatus={surfaceStatus}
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
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, background: 'var(--scene-bg)', overflow: 'hidden' }}>
        {(notice ?? geoTransform?.warning) && !presenting && (
          <SceneNotice
            failed={notice === 'failed'}
            warning={notice ? undefined : geoTransform?.warning}
            followMap={followMap}
            onRetry={() => void refetchGeo()}
          />
        )}
        {activeId !== null && hold.held ? (
          hold.checking
            ? <div className="flex-1 flex items-center justify-center" style={{ color: 'var(--scene-text-muted)' }}>Loading…</div>
            : <TrainingStill key={activeId} runId={activeId} onOpen={hold.open} />
        ) : activeId !== null ? (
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
            visible={visible}
            followMap={followMap}
            focus={focus}
            announcement={announcement}
            onLeaveTool={leaveTool}
          />
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center gap-3" style={{ color: 'var(--scene-text-muted)' }}>
            {running.length > 0 ? 'Reconstruction in progress…' : 'Select a reconstruction'}
            {running.length > 0 && (
              <Button variant="ghost" size="sm" onClick={() => setRequestedTab('reconstruct')}>Open Reconstruct</Button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
