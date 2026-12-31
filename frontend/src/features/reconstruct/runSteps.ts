import { COPYING, stepText } from '../../shared/jobs/status'
import { hasScene } from '../../shared/pipeline/stages'
import { lower } from '../../shared/utils/capital'
import { countOf } from '../../shared/utils/count'
import type { Job } from '../../types/api'

export interface RunStep {
  name: string
  text: string
  state: 'done' | 'active' | 'pending'
}

/** `at` is the number of the step in work, -1 before the first. Each step has its name, what it
    will do, and what to say once it is done. */
export const stepList = (steps: [name: string, later: string, done: string][], at: number, step: string | null): RunStep[] =>
  steps.map(([name, later, done], i) => ({
    name,
    text: i < at ? done : i === at ? `Now: ${lower(stepText(step ?? 'starting'))}` : later,
    state: i < at ? 'done' : i === at ? 'active' : 'pending',
  }))

/** What a run does one after the other, and how far it is. Empty for one whose steps are not
    known: another computer works on it, or it is being cancelled. */
export function runSteps(run: Pick<Job, 'status' | 'step' | 'frames_used'>, placed: string | null, trainer: boolean): RunStep[] {
  const at = run.status === 'pending' ? -1
    : run.status === 'running_colmap' ? (run.step === COPYING ? 0 : 1)
      : run.status === 'running_gsplat' ? 2 : null
  if (at === null) return []
  // Without a trainer a run ends with the camera positions.
  return stepList([
    ['Prepare', 'Copies the photos', `${countOf(run.frames_used, 'photo')} copied`],
    ['Align', 'Works out where each photo was taken', placed ? `${placed} photos placed` : 'Photos placed'],
    ['Train', 'Builds the 3D scene from the placed photos', ''],
    ['View', 'You can open the scene when it is ready', ''],
  ].slice(0, trainer ? 4 : 2) as [string, string, string][], at, run.step)
}

/** The newest finished run of the same quality, for how long another one will take. */
export const lastLike = (runs: Job[], preset: string | undefined) =>
  runs.find((run) => run.preset === preset && hasScene(run) && run.started_at && run.completed_at)
