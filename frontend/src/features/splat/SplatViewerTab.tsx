import ReadError from '../../shared/components/ReadError'
import { useCallback, useEffect, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, post } from '../../shared/api/client'
import { isLiveReconstructionStatus } from '../../shared/api/reconstructionStatusEvents'
import { useMapStore } from '../../shared/stores/mapStore'
import { Button } from '../../shared/components/Button'
import EmptyState from '../../shared/components/EmptyState'
import { useToast } from '../../shared/hooks/useToast'
import { ViewLoading } from '../../shared/navigation/ScreenLoading'
import type { SemanticStatus } from '../../types/api'
import { metresPerSceneUnit } from './useViewerCoords'
import { ALIGNMENT_ONLY_MESSAGE, hasScene } from '../../shared/pipeline/stages'
import { resolveActiveJobId } from './activeJob'
import type { SavedMeasurement } from './measureDrawing'
import {
  useAllJobsForSession, useAnnotations, useCoverageGaps, useGeoTransform, useMeasurements,
  useReconstructionDetails, useSemanticOverlay, useSemanticStatus, useSemanticSummary, useSystemResources,
} from './queries'
import { useDrawing } from './useDrawing'
import SplatCanvas from './SplatCanvas'
import SceneNotice from './SceneNotice'
import ScenePanels from './ScenePanels'
import TrainingStill from './TrainingStill'
import { useTrainingHold } from './useTrainingHold'

const NONE: SavedMeasurement[] = []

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
  /** The run that was chosen in the panel: it goes with the old scene, so the new one takes the focus. */
  const [pickedId, setPickedId] = useState<number | null>(null)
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
  const { data: coverageGaps, isError: gapsFailed } = useCoverageGaps(activeId, showCoverageGaps)
  const notes = useAnnotations(activeId)
  const { data: annotations = [] } = notes
  const saved = useMeasurements(activeId)
  const { data: measurements = NONE } = saved
  const { data: systemResources, isLoadingError: resourcesFailed } = useSystemResources()
  const { data: semanticStatus, isLoadingError: statusFailed } = useSemanticStatus(activeId)
  // Before they are computed there is nothing to read, and nothing would read it again afterwards.
  const labelled = semanticStatus?.semantic_status === 'complete'
  const { data: semanticSummary, isLoadingError: summaryFailed } = useSemanticSummary(activeId, showSemanticOverlay && labelled)
  const { data: semanticOverlay, isLoadingError: overlayFailed } = useSemanticOverlay(activeId, showSemanticOverlay && labelled)
  const queryClient = useQueryClient()
  const { addToast } = useToast()
  const semanticWorkflow = systemResources?.workflows.find((workflow) => workflow.key === 'semantic_labeling')
  const semanticMutation = useMutation({
    mutationFn: () => post<SemanticStatus>(`/reconstruction/${activeId!}/semantic-labels`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['semantic-status', activeId] })
    },
    onError: (err: Error) => addToast(err.message || 'The labels could not be computed', 'error'),
  })

  const geoAvailable = metresPerSceneUnit(geoTransform) !== null
  // 404 is the API's "this run has no geo-transform"; anything else is a failed request.
  const geoFailed = !!geoError && !(geoError instanceof ApiError && geoError.status === 404)
  const notice = activeId === null || geoPending || geoAvailable ? null : geoFailed ? 'failed' : 'missing'
  const hold = useTrainingHold(activeId)
  const drawing = useDrawing({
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
    drawing.leaveTool()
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
      <>
        <h1 className="sr-only">Scene</h1>
        <ViewLoading />
      </>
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
          description={aligned ? ALIGNMENT_ONLY_MESSAGE : 'No run of this session has made one. Start a run in Reconstruct.'}
        >
          <Button variant="ghost" onClick={() => setRequestedTab(aligned ? 'jobs' : 'reconstruct')}>
            {aligned ? 'Open Activity' : 'Open Reconstruct'}
          </Button>
        </EmptyState>
      </>
    )
  }

  const semantics = {
    shown: showSemanticOverlay,
    toggle: () => setShowSemanticOverlay((on) => !on),
    failed: statusFailed || (labelled ? summaryFailed || overlayFailed : resourcesFailed),
    status: semanticStatus,
    summary: semanticSummary,
    workflow: semanticWorkflow,
    starting: semanticMutation.isPending,
    compute: () => semanticMutation.mutate(),
    classes: visibleSemanticClasses,
    toggleClass: (index: number) => setVisibleSemanticClasses((before) => {
      const next = new Set(before)
      if (!next.delete(index)) next.add(index)
      return next
    }),
  }
  const panels = (
    <ScenePanels
      running={running}
      completed={completed}
      activeId={activeId}
      details={reconstructionDetails}
      onChooseRun={(id) => {
        setPickedId(id)
        setSelectedJobId(id)
      }}
      drawing={drawing}
      measuring={geoAvailable}
      geoTransform={geoAvailable ? geoTransform : undefined}
      notes={annotations}
      measurements={measurements}
      notesRead={notes.isLoadingError || saved.isLoadingError ? 'failed' : notes.isLoading || saved.isLoading ? 'loading' : 'done'}
      gaps={{
        shown: showCoverageGaps, toggle: () => setShowCoverageGaps((on) => !on),
        cells: coverageGaps, failed: gapsFailed,
      }}
      labels={semantics}
      notice={(notice ?? geoTransform?.warning) && (
        <SceneNotice
          failed={notice === 'failed'}
          warning={notice ? undefined : geoTransform?.warning}
          followMap={followMap}
          onRetry={() => void refetchGeo()}
        />
      )}
    />
  )

  return (
    <div className="fm-ground" data-theme="dark" data-presenting={presenting || undefined}>
      <h1 className="sr-only">Scene</h1>
      {activeId === null ? (
        <>
          <div className="fm-scene-cover">
            Reconstruction in progress…
            <Button variant="ghost" onClick={() => setRequestedTab('reconstruct')}>Open Reconstruct</Button>
          </div>
          {panels}
        </>
      ) : hold.checking ? (
        <p role="status" className="fm-scene-cover">Loading…</p>
      ) : hold.held ? (
        <>
          <TrainingStill key={activeId} runId={activeId} onOpen={hold.open} />
          {panels}
        </>
      ) : (
        <SplatCanvas
          key={activeId}
          reconstructionId={activeId}
          coverageGaps={coverageGaps ?? null}
          showCoverageGaps={showCoverageGaps}
          semanticOverlay={semanticOverlay ?? null}
          visibleSemanticClasses={visibleSemanticClasses}
          showSemanticOverlay={showSemanticOverlay}
          activeTool={drawing.activeTool}
          geoTransform={geoTransform}
          annotations={annotations}
          saved={measurements}
          measurePoints={drawing.measurePoints}
          measureMode={drawing.measureMode}
          onMeasurePoint={drawing.handleMeasurePoint}
          onMeasureClose={drawing.handleMeasureClose}
          onUndoPoint={drawing.undoPoint}
          drawing={drawing.drawing}
          locateClick={drawing.locateClick}
          presenting={presenting}
          onEnterPresentation={enterPresentationMode}
          onExitPresentation={exitPresentationMode}
          visible={visible}
          followMap={followMap}
          focus={drawing.focus}
          onLeaveTool={drawing.leaveTool}
          takeFocus={pickedId === activeId}
        >
          {panels}
        </SplatCanvas>
      )}
    </div>
  )
}
