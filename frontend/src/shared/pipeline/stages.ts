// Source of truth for a session's stages, its state, and the stage colors.
import type { Session, Job, CoverageResult, PreflightQualityReport, SystemResources } from '../../types/api'
import { isLiveReconstructionStatus } from '../api/reconstructionStatusEvents'

export type StageKey = 'import' | 'review' | 'align' | 'train' | 'view' | 'export'
/** `unknown` means the data needed to decide has not arrived, or failed to load. */
export type SessionState = 'active' | 'blocked' | 'needs_review' | 'stale' | 'failed' | 'finished' | 'unknown'
export type StageState = 'pending' | 'done' | Exclude<SessionState, 'finished'>
export type BestResult = 'scene' | 'map' | 'frames' | 'none'
export type CaptureSource = 'drone' | 'tesla'

export interface PipelineStage {
  key: StageKey
  name: string
  icon: string // Tabler icon name WITHOUT the 'ti-' prefix, e.g. 'upload'
  description: string // one sentence: what this step does
  tab: string
}

export type StageList = [PipelineStage, ...PipelineStage[]]

const DRONE_STAGES: StageList = [
  {
    key: 'import',
    name: 'Import',
    icon: 'upload',
    tab: 'map',
    description: 'Ingest geotagged frames from a DJI flight; read GPS and altitude per frame.',
  },
  {
    key: 'review',
    name: 'Review',
    icon: 'checks',
    tab: 'review',
    description: 'Flag blurry, dark, or no-GPS frames and pick the usable set.',
  },
  {
    key: 'align',
    name: 'Align',
    icon: 'affiliate',
    tab: 'reconstruct',
    description: "COLMAP structure-from-motion solves each frame's camera pose.",
  },
  {
    key: 'train',
    name: 'Train',
    icon: 'box',
    tab: 'reconstruct',
    description: 'Gaussian-splat training builds the 3D reconstruction.',
  },
  {
    key: 'view',
    name: 'View',
    icon: 'eye',
    tab: 'splat',
    description: 'Explore the reconstruction in 3D; measure, annotate, and find coverage gaps.',
  },
  {
    key: 'export',
    name: 'Export',
    icon: 'download',
    tab: 'export',
    description: 'Output an orthophoto, point cloud, mesh, or flythrough video.',
  },
]

/* The same steps in words that hold without GPS or a flight. Import opens the frames,
   because there is no map to open. */
const TESLA_DESCRIPTIONS: Record<StageKey, string> = {
  import: 'Add the clips of a drive.',
  review: 'Check which cameras recorded each minute and whether the clips can be used.',
  align: "Work out each frame's camera pose.",
  train: 'Build the 3D scene from the posed frames.',
  view: 'Explore the 3D scene.',
  export: 'Download what was built.',
}

const TESLA_STAGES = DRONE_STAGES.map((stage) => ({
  ...stage,
  tab: stage.key === 'import' ? 'review' : stage.tab,
  name: stage.key === 'review' ? 'Inspect' : stage.name,
  description: TESLA_DESCRIPTIONS[stage.key],
})) as StageList

/** How far a Tesla session's inspection is. `inspect_again`: stored by another version. */
export type Inspection =
  | 'not_inspected' | 'pending' | 'running' | 'complete' | 'failed' | 'cancelled' | 'interrupted'
  | 'inspect_again' | 'unavailable'

const AFTER_INSPECTION: Record<Inspection, [Exclude<StageState, 'pending' | 'done'>, string]> = {
  not_inspected: ['active', 'Inspect the clips'],
  pending: ['active', 'Watch the inspection'],
  running: ['active', 'Watch the inspection'],
  complete: ['active', 'Look at the clips'],
  failed: ['failed', 'Inspect the clips again'],
  interrupted: ['failed', 'Inspect the clips again'],
  cancelled: ['active', 'Inspect the clips'],
  inspect_again: ['stale', 'Inspect the clips again'],
  unavailable: ['blocked', 'Open the clips'],
}

export const STAGES_BY_SOURCE: Record<CaptureSource, StageList> = { drone: DRONE_STAGES, tesla: TESLA_STAGES }

// Stage status colors — kept as literal hex (not CSS vars) because they feed
// Three.js materials in ReconstructionLogo3D, which can't resolve var(). They mirror
// --tan / --accent / --sage / --danger-accent in index.css — keep in sync.
const STAGE_COLORS: Record<StageState, string> = {
  pending: '#C4A484',
  active: '#B87C4C',
  done: '#A8BBA3',
  failed: '#B5503C',
  blocked: '#B87C4C',
  needs_review: '#B87C4C',
  stale: '#B87C4C',
  unknown: '#C4A484',
}

/** The words every screen uses for the check before a run. */
export function preflightLabel(safe: string): string {
  return safe === 'yes' ? 'No problem found' : safe === 'caution' ? 'Check this' : 'Problem found'
}

export interface SessionInputs {
  source?: CaptureSource
  /** null: no session is selected. undefined: not loaded. */
  session?: Pick<Session, 'photo_count' | 'usable_count'> | null
  /** This session's runs. undefined: not loaded. */
  jobs?: (Pick<Job, 'id' | 'status'> & { step?: string })[]
  coverage?: CoverageResult | null
  preflight?: {
    safe_to_reconstruct: PreflightQualityReport['safe_to_reconstruct']
    coverage: Pick<PreflightQualityReport['coverage'], 'footprint_count'>
  }
  tools?: {
    colmap_available: boolean
    /** Runs go to another computer, so what is missing on this one does not matter. */
    remote_worker_enabled?: boolean
    accelerator: Pick<SystemResources['accelerator'], 'splat_backend_available'>
  }
  /** An orthophoto, mesh or flythrough of the 3D scene has been made. */
  exported?: boolean
  /** The result no longer matches its frames. Nothing in the API reports this yet. */
  stale?: boolean
  /** Tesla only. undefined: not loaded. */
  inspection?: Inspection
  /** Tesla only, once inspected. undefined: not loaded. */
  drives?: { measurement_state: string; window_saved: boolean }[]
  /** Tesla only: its scene builds, the newest first. undefined: not loaded. */
  scenes?: { state: string }[]
}

export interface SessionStatus {
  stageList: StageList
  stage: StageKey
  state: SessionState
  nextAction: { label: string; tab: string }
  result: BestResult
  stages: Record<StageKey, StageState>
}

export const ALIGNMENT_ONLY_MESSAGE = 'Photos placed, but no 3D scene: no splat trainer is installed.'

/** Whether a run left a 3D scene. A `colmap_only` run has camera poses but no splat. */
export function hasScene(job: Pick<Job, 'status'> & { step?: string }): boolean {
  return job.status === 'complete' && job.step !== 'colmap_only'
}

/** The newest run that left a 3D scene. */
export function latestScene<T extends Pick<Job, 'id' | 'status'> & { step?: string }>(jobs: T[]): T | null {
  return (
    jobs
      .filter(hasScene)
      .sort((a, b) => b.id - a.id)[0] ?? null
  )
}

/** An inspected Tesla session: measure a drive, choose a window of it, then Reconstruct. */
function afterDrives(
  drives: NonNullable<SessionInputs['drives']>,
): [StageKey, Exclude<StageState, 'pending' | 'done'>, string] {
  const some = (...states: string[]) => drives.some((d) => states.includes(d.measurement_state))
  if (some('pending', 'running')) return ['review', 'active', 'Watch the measurement']
  if (drives.some((d) => d.window_saved)) return ['align', 'active', 'Build a scene']
  if (some('complete')) return ['review', 'active', 'Choose a window']
  if (some('failed', 'interrupted')) return ['review', 'failed', 'Measure the drive again']
  if (some('measure_again')) return ['review', 'stale', 'Measure the drive again']
  return ['review', 'active', 'Measure a drive']
}

export function deriveSessionState(input: SessionInputs): SessionStatus {
  const { session, jobs, coverage, preflight, tools } = input
  const source = input.source ?? 'drone'
  const stageList = STAGES_BY_SOURCE[source]
  const latest = [...(jobs ?? [])].sort((a, b) => b.id - a.id)[0]
  const scene = latestScene(jobs ?? [])
  // A Tesla session has no map and no photos: what it has to show is inspected clips.
  const result: BestResult = scene || input.scenes?.some((s) => s.state === 'complete')
    ? 'scene'
    : source === 'tesla'
      ? input.inspection === 'complete' ? 'frames' : 'none'
      : coverage || (preflight?.coverage.footprint_count ?? 0) > 0
        ? 'map'
        : (session?.photo_count ?? 0) > 0
          ? 'frames'
          : 'none'

  const at = (stage: StageKey, state: SessionState, label: string, tab?: string): SessionStatus => {
    const index = stageList.findIndex((s) => s.key === stage)
    const stages = Object.fromEntries(
      stageList.map((s, i) => [
        s.key,
        state === 'finished' || i < index ? 'done' : i > index ? 'pending' : state,
      ]),
    ) as Record<StageKey, StageState>
    const nextAction = { label, tab: tab ?? stageList[index]!.tab }
    return { stageList, stage, state, nextAction, result, stages }
  }
  const unknown = (stage: StageKey) => at(stage, 'unknown', 'Waiting for session data')

  if (session === null) return at('import', 'active', 'Import frames')
  if (session === undefined) return unknown('import')

  if (source === 'tesla') {
    if (!input.inspection) return unknown('review')
    const build = input.scenes?.[0]?.state
    if (build === 'pending' || build === 'running') return at('train', 'active', 'Watch the build')
    if (build === 'failed' || build === 'interrupted') return at('train', 'failed', 'Check the failed build')
    if (result === 'scene') return at('view', 'active', 'Open the scene')
    if (input.inspection === 'complete' && input.drives?.length) return at(...afterDrives(input.drives))
    const [state, label] = AFTER_INSPECTION[input.inspection]
    return at('review', state, label)
  }

  const firstUndone: StageKey = !session.photo_count ? 'import' : !session.usable_count ? 'review' : 'align'
  if (jobs === undefined) return unknown(firstUndone)

  if (latest && isLiveReconstructionStatus(latest.status)) {
    return at(
      latest.status === 'running_gsplat' ? 'train' : 'align',
      'active',
      latest.status === 'cancelling' ? 'Wait for the run to stop' : 'Watch progress',
    )
  }
  if (latest?.status === 'failed') return at('align', 'failed', 'Check the failed run')

  if (scene) {
    if (input.stale) return at('align', 'stale', 'Run reconstruction again')
    return input.exported
      ? at('export', 'finished', 'View the result', 'splat')
      : at('export', 'active', 'Export results')
  }
  if (jobs.some((job) => job.status === 'complete')) {
    if (!tools) return unknown('train')
    return tools.accelerator.splat_backend_available || tools.remote_worker_enabled
      ? at('train', 'active', 'Run reconstruction again')
      : at('train', 'blocked', 'Install a splat trainer', 'jobs')
  }

  if (!session.photo_count) return at('import', 'active', 'Import frames')
  if (!session.usable_count) return at('review', 'blocked', 'Review frames')
  if (tools && !tools.colmap_available && !tools.remote_worker_enabled) return at('align', 'blocked', 'Install COLMAP', 'jobs')
  if (!tools || !preflight) return unknown('align')
  if (preflight.safe_to_reconstruct !== 'yes') {
    return at('align', 'needs_review', 'Check frame quality', 'review')
  }
  return at('align', 'active', 'Start reconstruction')
}

const STATE_LABELS: Record<Exclude<SessionState, 'active'>, string> = {
  blocked: 'Blocked',
  needs_review: 'Needs review',
  stale: 'Stale',
  failed: 'Failed',
  finished: 'Finished',
  unknown: 'Unknown',
}

/** The words every screen uses for a session's state. */
export function describeState({ stageList, stage, state }: Pick<SessionStatus, 'stageList' | 'stage' | 'state'>): string {
  return state === 'active' ? stageList.find((s) => s.key === stage)!.name : STATE_LABELS[state]
}

export function stageColor(state: StageState): string {
  return STAGE_COLORS[state]
}

// --- Logo motion: maps live pipeline state to the visual scalars shared by the
// 2D splat-trio LogoMark and the 3D ReconstructionLogo3D, so they stay in sync.

export interface LogoMotion {
  /** 0..1 — how far points have moved from scatter to their terrain target. */
  organization: number
  /** 0..1 — splat size / softness (peaks during Train). */
  bloom: number
  /** 0..1 — terrain landform resolve (View/Export). */
  solid: number
  /** Index of the active stage in the drone stage list, or -1 if no stage is active (including when a stage is failed). */
  activeIndex: number
  failed: boolean
}

// Keyframes indexed by number of completed stages (0..6). Validated in the
// interactive concept mockups during design.
const ORG_KEYS = [0.04, 0.12, 0.45, 0.82, 0.95, 1.0, 1.0]
const BLOOM_KEYS = [0.18, 0.22, 0.45, 1.0, 0.72, 0.58, 0.5]
const SOLID_KEYS = [0.0, 0.0, 0.12, 0.35, 0.7, 0.95, 1.0]

export function deriveLogoMotion(states: Record<StageKey, StageState>): LogoMotion {
  let doneCount = 0
  let activeIndex = -1
  let failed = false
  DRONE_STAGES.forEach((stage, i) => {
    const st = states[stage.key]
    if (st === 'done') doneCount += 1
    if (st === 'active' && activeIndex === -1) activeIndex = i
    if (st === 'failed') failed = true
  })
  const idx = Math.max(0, Math.min(6, doneCount))
  return {
    organization: ORG_KEYS[idx]!,
    bloom: BLOOM_KEYS[idx]!,
    solid: SOLID_KEYS[idx]!,
    activeIndex,
    failed,
  }
}

// Stage ramp tan → amber → sage as organization climbs 0→1. Literal rgb (not CSS
// vars) so the 2D reactive trio and the 3D cloud (which can't resolve var())
// render the same colors. Mirrors --tan / amber / --sage.
const RAMP_TAN = '#C4A484'
const RAMP_AMBER = '#C8902F'
const RAMP_SAGE = '#A8BBA3'

function rampLerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}
function rampHex(h: string): [number, number, number] {
  return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]
}
function rampMix(c1: string, c2: string, t: number): string {
  const a = rampHex(c1)
  const b = rampHex(c2)
  return `rgb(${Math.round(rampLerp(a[0], b[0], t))}, ${Math.round(rampLerp(a[1], b[1], t))}, ${Math.round(rampLerp(a[2], b[2], t))})`
}

export function logoRampColor(organization: number): string {
  const c = Math.max(0, Math.min(1, organization))
  return c < 0.5 ? rampMix(RAMP_TAN, RAMP_AMBER, c / 0.5) : rampMix(RAMP_AMBER, RAMP_SAGE, (c - 0.5) / 0.5)
}
