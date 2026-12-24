import { useSessionSource } from '../../shared/pipeline/useSessionSource'
import type { Dispatch, SetStateAction } from 'react'
import { apiUrl } from '../../shared/api/client'
import { isLiveJobStatus } from '../../shared/jobs/status'
import type {
  Annotation, CoverageGapCell, Job, Reconstruction, SemanticStatus, SemanticSummary, SystemResources,
} from '../../types/api'
import { SEMANTIC_CLASS_COLORS } from '../../types/api'
import type { ProfileSample, VolumeResult } from './measurementMath'
import ProfilePanel from './ProfilePanel'
import VolumePanel from './VolumePanel'
import { GeoTransformPanel, RunningCard, TrainingMetricsPanel } from './SidebarPanels'
import ViewerToolbar from './ViewerToolbar'
import AnnotationsList from './AnnotationsList'
import { GAP_COLORS } from './sceneLayers'
import { SEMANTIC_CLASS_NAMES } from './types'
import type { ActiveTool } from './types'

interface SplatSidebarProps {
  running: Job[]
  completed: Job[]
  activeId: number | null
  setSelectedJobId: (id: number) => void
  reconstructionDetails: Reconstruction | undefined
  selectedJobComplete: boolean
  activeTool: ActiveTool
  onToolChange: (tool: ActiveTool) => void
  geoAvailable: boolean
  hasMeasurePoints: boolean
  onClearMeasure: () => void
  surfaceToolsUnavailableReason: string | null
  surfaceStatus: { kind: 'loading' | 'error' | 'ready'; text: string } | null
  splitPaneActive: boolean
  toggleSplitPane: () => void
  showCoverageGaps: boolean
  setShowCoverageGaps: Dispatch<SetStateAction<boolean>>
  gapsFetching: boolean
  coverageGaps: CoverageGapCell[] | undefined
  semanticStatus: SemanticStatus | undefined
  semanticSummary: SemanticSummary | undefined
  semanticWorkflow: SystemResources['workflows'][number] | undefined
  semanticPending: boolean
  onComputeSemantics: () => void
  showSemanticOverlay: boolean
  setShowSemanticOverlay: Dispatch<SetStateAction<boolean>>
  visibleSemanticClasses: Set<number>
  setVisibleSemanticClasses: Dispatch<SetStateAction<Set<number>>>
  annotations: Annotation[]
  profileSamples: ProfileSample[]
  volumeResult: VolumeResult | null
}

export default function SplatSidebar({
  running,
  completed,
  activeId,
  setSelectedJobId,
  reconstructionDetails,
  selectedJobComplete,
  activeTool,
  onToolChange,
  geoAvailable,
  hasMeasurePoints,
  onClearMeasure,
  surfaceToolsUnavailableReason,
  surfaceStatus,
  splitPaneActive,
  toggleSplitPane,
  showCoverageGaps,
  setShowCoverageGaps,
  gapsFetching,
  coverageGaps,
  semanticStatus,
  semanticSummary,
  semanticWorkflow,
  semanticPending,
  onComputeSemantics,
  showSemanticOverlay,
  setShowSemanticOverlay,
  visibleSemanticClasses,
  setVisibleSemanticClasses,
  annotations,
  profileSamples,
  volumeResult,
}: SplatSidebarProps) {
  const tesla = useSessionSource() === 'tesla'
  const semanticAvailable = semanticWorkflow?.available ?? false
  return (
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
            onToolChange={onToolChange}
            geoTransformAvailable={geoAvailable}
            hasMeasurePoints={hasMeasurePoints}
            onClearMeasure={onClearMeasure}
            surfaceToolsUnavailableReason={surfaceToolsUnavailableReason}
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

      {activeId !== null && selectedJobComplete && !tesla && (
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
                onComputeSemantics()
              }
            }}
            disabled={!semanticAvailable || semanticPending || isLiveJobStatus(semanticStatus?.semantic_status)}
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

      <ProfilePanel samples={profileSamples} onClear={onClearMeasure} />

      {volumeResult && (
        <VolumePanel
          volume={volumeResult}
          referenceElevation={volumeResult.referenceElevationM}
          onClear={onClearMeasure}
        />
      )}
    </div>
  )
}
