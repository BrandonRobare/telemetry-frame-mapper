import { apiUrl } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import ReadError from '../../shared/components/ReadError'
import { isLiveJobStatus } from '../../shared/jobs/status'
import { capital } from '../../shared/utils/capital'
import { SEMANTIC_CLASS_COLORS } from '../../types/api'
import type { CoverageGapCell, SemanticStatus, SemanticSummary, SystemResources } from '../../types/api'
import { GAP_COLORS } from './sceneLayers'
import type { SceneControls } from './scene'
import { SEMANTIC_CLASS_NAMES } from './types'

export interface GapsLayer {
  shown: boolean
  toggle(): void
  cells: CoverageGapCell[] | undefined
  failed: boolean
}

export interface LabelsLayer {
  shown: boolean
  toggle(): void
  /** Something about them could not be read. */
  failed: boolean
  status: SemanticStatus | undefined
  summary: SemanticSummary | undefined
  workflow: SystemResources['workflows'][number] | undefined
  starting: boolean
  compute(): void
  classes: Set<number>
  toggleClass(index: number): void
}

/** Names for what the server says is missing. */
const TOOLS: Record<string, string> = {
  colmap: 'COLMAP', accelerator_cuda: 'an NVIDIA GPU', splat_backend: 'a trainer', transformers: 'the Python package transformers',
}

const GAPS = [['sparse', 'Sparse'], ['thin', 'Thin'], ['very_sparse', 'Very sparse']] as const

/** What can be laid over the whole scene, or made from it. */
export default function SceneActions({ runId, scene, gaps, labels, flying, onFly }: {
  runId: number
  /** null while the scene is not loaded: then there is only the download. */
  scene: SceneControls | null
  gaps: GapsLayer
  labels: LabelsLayer
  flying: boolean
  onFly: (open: boolean) => void
}) {
  return (
    <>
      <div className="fm-panel fm-line">
        {scene && (
          <>
            <Button variant="quiet" aria-pressed={gaps.shown} onClick={gaps.toggle}>Coverage gaps</Button>
            <Button variant="quiet" aria-pressed={labels.shown} onClick={labels.toggle}>Semantic labels</Button>
            <Button variant="quiet" data-opens="flythrough" aria-expanded={flying} onClick={() => onFly(!flying)}>
              {scene.recording ? 'Recording…' : 'Flythrough'}
            </Button>
            <Button variant="quiet" disabled={scene.recording} onClick={() => { if (!scene.present()) onFly(true) }}>Present</Button>
          </>
        )}
        <a
          href={apiUrl(`/reconstruction/${runId}/pointcloud`)} download={`pointcloud_${runId}.las`}
          className="fm-button" data-variant="quiet"
        >
          Download LAS
        </a>
      </div>
      {scene && gaps.shown && (
        <div className="fm-panel fm-legend">
          {gaps.failed ? <p role="alert">The coverage gaps could not be computed.</p>
            : !gaps.cells ? <p role="status">Looking for gaps…</p>
              : gaps.cells.length === 0 ? <p role="status">No gaps found.</p>
                : GAPS.map(([level, name]) => (
                  <span key={level}>
                    <i style={{ background: `#${GAP_COLORS[level].toString(16).padStart(6, '0')}` }} />
                    {name}
                  </span>
                ))}
        </div>
      )}
      {scene && labels.shown && <Labels labels={labels} />}
    </>
  )
}

function Labels({ labels: { failed, status, summary, workflow, starting, compute, classes, toggleClass } }: { labels: LabelsLayer }) {
  if (failed) return <div className="fm-panel fm-legend"><ReadError what="the labels" /></div>
  if (summary) {
    return (
      <div className="fm-panel fm-legend" role="group" aria-label="Classes shown">
        {SEMANTIC_CLASS_NAMES.map((name, i) => (
          <Button key={name} variant="quiet" aria-pressed={classes.has(i)} onClick={() => toggleClass(i)}>
            <i style={{ background: SEMANTIC_CLASS_COLORS[name] }} />
            {capital(name)} {(summary.class_counts[name] ?? 0).toLocaleString()}
          </Button>
        ))}
      </div>
    )
  }
  if (!status || !workflow || status.semantic_status === 'complete') {
    return <div className="fm-panel fm-legend"><p role="status">Reading the labels…</p></div>
  }
  const running = starting || isLiveJobStatus(status.semantic_status)
  return (
    <div className="fm-panel fm-legend">
      {status.semantic_error && <p role="alert">{status.semantic_error}</p>}
      {running ? <p role="status">Computing the labels…</p> : workflow.available ? (
        <>
          <p>
            Sorts the scene into ground, vegetation, structures, vehicles and water. Downloads NVIDIA&apos;s SegFormer
            model on first use. Its licence is for research or evaluation only.
          </p>
          <Button variant="ghost" onClick={compute}><Icon name="layers" />Compute labels</Button>
        </>
      ) : <p>Labels cannot be computed here. Missing: {workflow.missing.map((key) => TOOLS[key] ?? key).join(', ')}.</p>}
    </div>
  )
}
