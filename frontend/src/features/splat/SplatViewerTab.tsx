import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { isLiveJobStatus } from '../../shared/jobs/status'
import { apiUrl, post } from '../../shared/api/client'
import { isLiveReconstructionStatus } from '../../shared/api/reconstructionStatusEvents'
import { useMapStore } from '../../shared/stores/mapStore'
import EmptyState from '../../shared/components/EmptyState'
import { useToast } from '../../shared/hooks/useToast'
import type { SemanticStatus } from '../../types/api'
import { SEMANTIC_CLASS_COLORS } from '../../types/api'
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
import ProfilePanel from './ProfilePanel'
import VolumePanel from './VolumePanel'
import {
  useAllJobsForSession, useAnnotations, useCoverageGaps, useGeoTransform, useReconstructionDetails,
  useSemanticOverlay, useSemanticStatus, useSemanticSummary, useSystemResources,
} from './queries'
import { SEMANTIC_CLASS_NAMES } from './types'
import type { ActiveTool, MeasurePoint } from './types'
import { GeoTransformPanel, RunningCard, TrainingMetricsPanel } from './SidebarPanels'
import ViewerToolbar from './ViewerToolbar'
import AnnotationsList from './AnnotationsList'
import SplatCanvas from './SplatCanvas'
import { GAP_COLORS } from './sceneLayers'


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
  const semanticAvailable = semanticWorkflow?.available ?? false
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
        Loading…
      </div>
    )
  }

  if (running.length === 0 && completed.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center" style={{ color: 'var(--text-muted)' }}>
        No reconstructions for this session. Start one in the Reconstruct tab.
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
      {/* Sidebar — hidden in presentation mode for a clean, chrome-free view */}
      {!presenting && (
      <div
        style={{
          width: 200, padding: 12, borderRight: '1px solid var(--border)',
          background: 'var(--surface)', display: 'flex', flexDirection: 'column', gap: 8,
          overflowY: 'auto',
        }}
      >
        {running.length > 0 && (
          <>
            <p className="text-xs font-medium" style={{ color: 'var(--text-muted)', margin: '4px 0 2px' }}>
              In Progress
            </p>
            {running.map((job) => <RunningCard key={job.id} job={job} />)}
          </>
        )}
        {completed.length > 0 && (
          <>
            <p
              className="text-xs font-medium"
              style={{ color: 'var(--text-muted)', margin: running.length > 0 ? '8px 0 2px' : '4px 0 2px' }}
            >
              Completed
            </p>
            {completed.map((job) => (
              <button
                key={job.id}
                onClick={() => setSelectedJobId(job.id)}
                style={{
                  background: activeId === job.id ? 'var(--accent-soft)' : 'none',
                  border: activeId === job.id ? '1px solid var(--accent)' : '1px solid transparent',
                  borderRadius: 'var(--radius-md)', padding: '8px 10px', cursor: 'pointer',
                  textAlign: 'left', fontFamily: 'inherit',
                }}
              >
                <p className="text-xs font-medium" style={{ color: 'var(--text)', margin: '0 0 2px' }}>
                  #{job.id} · {job.preset}
                </p>
                <p className="text-xs" style={{ color: 'var(--text-muted)', margin: 0 }}>
                  {job.frames_used} frames
                </p>
              </button>
            ))}
          </>
        )}

        {activeId !== null && <GeoTransformPanel reconstructionId={activeId} />}

        {reconstructionDetails && (
          <p className="text-xs" style={{ color: 'var(--text-muted)', margin: '4px 0 2px' }}>
            {reconstructionDetails.frames_registered != null
              ? `${reconstructionDetails.frames_registered}/${reconstructionDetails.frames_used} frames registered`
              : `${reconstructionDetails.frames_used} frames`}
          </p>
        )}

        {activeId !== null && selectedJobComplete && (
          <>
            <ViewerToolbar
              activeTool={activeTool}
              onToolChange={(tool) => {
                // Every tool starts a new drawing; points must not carry over between them.
                handleClearMeasure()
                setActiveTool(tool)
              }}
              geoTransformAvailable={geoAvailable}
              hasMeasurePoints={measurePoints.length > 0}
              onClearMeasure={handleClearMeasure}
              surfaceToolsUnavailableReason={surfaceGate.available ? null : surfaceGate.reason}
              surfaceStatus={surfaceStatus}
            />
            <button
              onClick={toggleSplitPane}
              style={{
                padding: '4px 8px', borderRadius: 'var(--radius-sm)', fontSize: 11, marginTop: 4,
                border: splitPaneActive ? '1px solid var(--accent)' : '1px solid var(--border)',
                background: splitPaneActive ? 'var(--accent-soft)' : 'var(--surface-2)',
                color: splitPaneActive ? 'var(--accent-strong)' : 'var(--text-muted)',
                cursor: 'pointer', fontFamily: 'inherit', width: '100%', textAlign: 'left',
              }}
            >
              {splitPaneActive ? '⊟ Full 3D' : '⊞ Split View'}
            </button>
            <a
              href={apiUrl(`/reconstruction/${activeId}/pointcloud`)}
              download={`pointcloud_${activeId}.las`}
              style={{
                display: 'block',
                padding: '4px 8px',
                borderRadius: 'var(--radius-sm)',
                fontSize: 11,
                marginTop: 4,
                border: '1px solid var(--accent-soft)',
                background: 'var(--accent-soft)',
                color: 'var(--accent-strong)',
                textDecoration: 'none',
              }}
            >
              Download LAS
            </a>
          </>
        )}

        {reconstructionDetails?.training_metrics && (
          <TrainingMetricsPanel metrics={reconstructionDetails.training_metrics} />
        )}

        {activeId !== null && selectedJobComplete && (
          <div style={{ marginTop: 8 }}>
            <button
              onClick={() => setShowCoverageGaps((v) => !v)}
              disabled={gapsFetching}
              style={{
                width: '100%',
                padding: '4px 8px',
                borderRadius: 'var(--radius-sm)',
                border: showCoverageGaps ? '1px solid var(--danger-accent)' : '1px solid var(--border)',
                background: showCoverageGaps ? 'var(--danger-soft)' : 'var(--surface-2)',
                color: showCoverageGaps ? 'var(--danger)' : 'var(--text-muted)',
                cursor: gapsFetching ? 'default' : 'pointer',
                fontFamily: 'inherit',
                fontSize: 11,
                textAlign: 'left',
              }}
            >
              {gapsFetching ? '⟳ Computing…' : showCoverageGaps ? '◉ Coverage Gaps' : '○ Coverage Gaps'}
            </button>
            {showCoverageGaps && !gapsFetching && coverageGaps && coverageGaps.length > 0 && (
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 4, flexWrap: 'wrap' }}>
                {([
                  { level: 'sparse', label: 'sparse' },
                  { level: 'thin', label: 'thin' },
                  { level: 'very_sparse', label: 'very sparse' },
                ] as const).map(({ level, label }) => (
                  <span key={label} style={{ display: 'flex', alignItems: 'center', gap: 3, fontSize: 10, color: 'var(--text-muted)' }}>
                    <span style={{ width: 8, height: 8, background: `#${GAP_COLORS[level].toString(16).padStart(6, '0')}`, borderRadius: 1, display: 'inline-block', opacity: 0.7 }} />
                    {label}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {activeId !== null && selectedJobComplete && reconstructionDetails?.splat_path && (
          <div style={{ marginTop: 8 }}>
            <button
              onClick={() => {
                if (semanticStatus?.semantic_status === 'complete') {
                  setShowSemanticOverlay((v) => !v)
                } else {
                  semanticMutation.mutate()
                }
              }}
              disabled={!semanticAvailable || semanticMutation.isPending || isLiveJobStatus(semanticStatus?.semantic_status)}
              title={semanticAvailable ? 'Compute or show semantic labels' : `Semantic labeling unavailable: ${(semanticWorkflow?.missing ?? []).join(', ')}`}
              style={{
                width: '100%', padding: '4px 8px', borderRadius: 'var(--radius-sm)',
                border: showSemanticOverlay ? '1px solid var(--accent)' : '1px solid var(--border)',
                background: showSemanticOverlay ? 'var(--accent-soft)' : 'var(--surface-2)',
                color: showSemanticOverlay ? 'var(--accent-strong)' : 'var(--text-muted)',
                cursor: semanticAvailable ? 'pointer' : 'not-allowed', fontFamily: 'inherit', fontSize: 11,
                textAlign: 'left', opacity: semanticAvailable ? 1 : 0.55,
              }}
            >
              {isLiveJobStatus(semanticStatus?.semantic_status)
                ? '⟳ Semantic labels…'
                : semanticStatus?.semantic_status === 'complete'
                  ? showSemanticOverlay ? '◉ Semantic Labels' : '○ Semantic Labels'
                  : 'Compute semantic labels'}
            </button>
            {semanticStatus?.semantic_error && (
              <p style={{ color: 'var(--danger)', fontSize: 10, margin: '4px 0 0' }}>{semanticStatus.semantic_error}</p>
            )}
            {showSemanticOverlay && semanticSummary && (
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 }}>
                {SEMANTIC_CLASS_NAMES.map((name, idx) => (
                  <button
                    key={name}
                    onClick={() => setVisibleSemanticClasses((prev) => {
                      const next = new Set(prev)
                      if (next.has(idx)) next.delete(idx); else next.add(idx)
                      return next
                    })}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 3, fontSize: 10,
                      border: '1px solid var(--border)', borderRadius: 2, padding: '2px 4px',
                      background: visibleSemanticClasses.has(idx) ? 'var(--surface-2)' : 'transparent',
                      color: 'var(--text-muted)', cursor: 'pointer', fontFamily: 'inherit',
                    }}
                  >
                    <span style={{ width: 7, height: 7, background: SEMANTIC_CLASS_COLORS[name], display: 'inline-block' }} />
                    {name} {semanticSummary.class_counts[name] ?? 0}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}


        {activeId !== null && (
          <AnnotationsList reconstructionId={activeId} annotations={annotations} />
        )}

        <ProfilePanel samples={profileSamples} onClear={handleClearMeasure} />

        {volumeResult && (
          <VolumePanel
            volume={volumeResult}
            referenceElevation={volumeResult.referenceElevationM}
            onClear={handleClearMeasure}
          />
        )}
      </div>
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
