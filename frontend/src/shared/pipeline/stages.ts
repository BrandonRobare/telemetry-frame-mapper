// Source of truth for a session's stages, its state, and the stage colors.
import type { Session, SessionProgress, ListedSession, Job, CoverageResult, PreflightQualityReport, SystemResources } from '../../types/api'
import { isLiveReconstructionStatus } from '../api/reconstructionStatusEvents'
import type { StateKind } from '../components/Badge'
import { RECONSTRUCTION_ACTIVITY_LABELS } from '../jobs/status'

export type StageKey = 'import' | 'review' | 'align' | 'train' | 'view' | 'export'
/** `unknown` means the data needed to decide has not arrived, or failed to load. */
export type SessionState = 'active' | 'blocked' | 'needs_review' | 'stale' | 'failed' | 'finished' | 'unknown'
export type StageState = 'pending' | 'done' | Exclude<SessionState, 'finished'>
export type BestResult = 'scene' | 'map' | 'frames' | 'none'
export type CaptureSource = 'drone' | 'tesla'

export interface PipelineStage {
  key: StageKey
  name: string
  description: string // one sentence: what this step does
  tab: string
}

export type StageList = [PipelineStage, ...PipelineStage[]]

const DRONE_STAGES: StageList = [
  {
    key: 'import',
    name: 'Import',
    tab: 'map',
    description: 'Add the photos of a flight. The app reads when and where each was taken.',
  },
  {
    key: 'review',
    name: 'Review',
    tab: 'review',
    description: 'See which photos are blurry, dark or without GPS, and choose which to use.',
  },
  {
    key: 'align',
    name: 'Align',
    tab: 'reconstruct',
    description: 'The app works out where each photo was taken from.',
  },
  {
    key: 'train',
    name: 'Train',
    tab: 'reconstruct',
    description: 'The app builds the 3D scene from the placed photos.',
  },
  {
    key: 'view',
    name: 'View',
    tab: 'splat',
    description: 'Look around in the scene, measure, and add notes.',
  },
  {
    key: 'export',
    name: 'Export',
    tab: 'export',
    description: 'Make files for other programs, a report, or a link to share.',
  },
]

/* The same steps in words that hold without GPS or a flight. Import opens the frames,
   because there is no map to open. */
const TESLA_DESCRIPTIONS: Record<StageKey, string> = {
  import: 'Add the clips of a drive.',
  review: 'Check which cameras recorded each minute and whether the clips can be used.',
  align: 'The app works out where each picture was taken from.',
  train: 'The app builds the 3D scene from the placed pictures.',
  view: 'Look around in the scene.',
  export: 'A drive cannot be exported yet.',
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

export interface SessionInputs {
  source?: CaptureSource
  /** null: no session is selected. undefined: not loaded. */
  session?: Pick<Session, 'photo_count' | 'usable_count'> | null
  /** The import that goes on, if there is one. Its photos are not counted yet. */
  importing?: Pick<SessionProgress, 'processed' | 'total'> | null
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
  drives?: { measurement_state: string; window_saved: boolean; scene_possible: boolean }[]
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
  if (drives.some((d) => d.scene_possible)) return ['align', 'active', 'Build a scene']
  if (drives.some((d) => d.measurement_state === 'complete' && !d.window_saved)) return ['review', 'active', 'Choose a window']
  if (some('failed', 'interrupted')) return ['review', 'failed', 'Measure the drive again']
  if (some('measure_again')) return ['review', 'stale', 'Measure the drive again']
  // Every window is saved, and none can become a scene. They are still good for the route.
  if (!some('not_measured', 'cancelled')) return ['review', 'active', 'Look at the clips']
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

  if (session === null) return at('import', 'active', 'Import photos')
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
    if (input.stale) return at('align', 'stale', 'Run again')
    return at('view', input.exported ? 'finished' : 'active', 'Open the scene')
  }
  if (jobs.some((job) => job.status === 'complete')) {
    if (!tools) return unknown('train')
    return tools.accelerator.splat_backend_available || tools.remote_worker_enabled
      ? at('train', 'active', 'Run again')
      : at('train', 'blocked', 'Install a splat trainer', 'jobs')
  }

  if (!session.photo_count) {
    return input.importing ? at('import', 'active', 'Watch the import', 'overview') : at('import', 'active', 'Import photos')
  }
  if (!session.usable_count) return at('review', 'blocked', 'Review photos')
  if (tools && !tools.colmap_available && !tools.remote_worker_enabled) return at('align', 'blocked', 'Install COLMAP', 'jobs')
  if (!tools || !preflight) return unknown('align')
  if (preflight.safe_to_reconstruct !== 'yes') {
    return at('align', 'needs_review', 'Check the photos', 'review')
  }
  return at('align', 'active', 'Start a run')
}

/* The next step on a phone, where there is no room for more than 16 characters. */
const SHORT_STEPS: Record<string, string> = {
  'Check the failed build': 'Check build',
  'Check the failed run': 'Check run',
  'Inspect the clips': 'Inspect clips',
  'Inspect the clips again': 'Inspect again',
  'Install a splat trainer': 'Install trainer',
  'Look at the clips': 'Open clips',
  'Measure the drive again': 'Measure again',
  'Open the scene': 'Open scene',
  'Start a run': 'Start run',
  'Wait for the run to stop': 'Progress',
  'Watch progress': 'Progress',
  'Watch the build': 'Progress',
  'Watch the import': 'Progress',
  'Watch the inspection': 'Progress',
  'Watch the measurement': 'Progress',
}

export const shortStep = (label: string) => SHORT_STEPS[label] ?? label

type Run = { status: string; step?: string | null; progress_pct?: number }

/** The words every screen uses for what a session has come to. */
export const CONDITIONS: Record<ListedSession['state'], { label: string; kind: StateKind }> = {
  importing: { label: 'Importing', kind: 'plain' },
  no_photos: { label: 'No photos', kind: 'plain' },
  no_usable_photos: { label: 'No usable photos', kind: 'plain' },
  no_run: { label: 'No run yet', kind: 'plain' },
  running: { label: 'Running', kind: 'plain' },
  failed: { label: 'Last run failed', kind: 'failed' },
  positions_only: { label: 'Camera positions only', kind: 'plain' },
  ready: { label: 'Scene ready', kind: 'done' },
}

/** The newest run that still counts. `runs` start with the newest. */
export const lastRun = <T extends { status: string }>(runs: T[]) => runs.find((run) => run.status !== 'cancelled' && run.status !== 'archived')

/** What a session has come to. The newest run that still counts decides, but one that only
    placed the cameras does not hide an earlier scene. The server's lists follow the same rule
    (session_list.py); tests/session_states.json holds the cases for both. */
export function conditionOf({ source, session, runs, importing }: {
  source: CaptureSource
  session: Pick<Session, 'photo_count' | 'usable_count'>
  runs: Run[]
  importing?: SessionInputs['importing']
}): ListedSession['state'] {
  const run = lastRun(runs)
  if (!run) {
    if (source === 'drone' && !session.photo_count) return importing ? 'importing' : 'no_photos'
    if (source === 'drone' && !session.usable_count) return 'no_usable_photos'
    return 'no_run'
  }
  if (run.status === 'complete') {
    return runs.some((r) => r.status === 'complete' && r.step !== 'colmap_only') ? 'ready' : 'positions_only'
  }
  return run.status === 'failed' || run.status === 'interrupted' ? 'failed' : 'running'
}

/** The same in a few words, with how far a run or an import is. */
export function sessionCondition({ source, session, runs, importing }: {
  source: CaptureSource
  session: SessionInputs['session']
  importing?: SessionInputs['importing']
  /** This session's runs or scene builds, the newest first. undefined: not loaded. */
  runs: Run[] | undefined
}): string {
  if (session === null) return 'No session yet'
  if (session === undefined || runs === undefined) return 'Loading…'
  const condition = conditionOf({ source, session, runs, importing })
  if (condition === 'importing' && importing!.total) return `Importing, ${importing!.processed} of ${importing!.total}`
  if (condition !== 'running') return CONDITIONS[condition].label
  const run = lastRun(runs)!
  // The scene builds of a drive are only ever `running`.
  const doing = (RECONSTRUCTION_ACTIVITY_LABELS as Record<string, string>)[run.status] ?? 'Building the scene'
  return run.status === 'pending' || run.progress_pct === undefined ? doing : `${doing}, ${Math.floor(run.progress_pct)}%`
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

