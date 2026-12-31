// One table of session states, asserted against the pure function and against every
// screen that shows a state.
import { asksForRuns, jsonResponse } from './api'
import type { SessionState, StageKey, BestResult, SessionInputs } from '../shared/pipeline/stages'

/** undefined = still loading. */
export type Inputs = Omit<SessionInputs, 'session' | 'jobs'> & {
  session: { photo_count: number; usable_count: number } | null | undefined
  jobs: { id: number; status: string; step?: string }[] | undefined
}

export interface SessionCase {
  name: string
  inputs: Inputs
  /** Query paths that answer with a 500 instead of staying pending. */
  errors?: string[]
  /** What Overview says at the step the session is at. null: it has none. */
  step?: string | null
  expected: {
    stage: StageKey
    state: SessionState
    label: string
    next: string
    result: BestResult
    /** The words under the session's name. */
    condition: string
  }
}

const frames = { photo_count: 32, usable_count: 25 }
const tools = (colmap = true, splat = true, remote = false) => ({
  colmap_available: colmap,
  remote_worker_enabled: remote,
  accelerator: { splat_backend_available: splat },
})
const preflight = (safe_to_reconstruct = 'yes', footprint_count = 25) => ({
  safe_to_reconstruct,
  coverage: { footprint_count },
})
const base = { session: frames, jobs: [], preflight: preflight(), tools: tools(), coverage: null, exported: false }
const run = (id: number, status: string, step = 'done') => ({ id, status, step })
const want = (stage: StageKey, state: SessionState, label: string, next: string, result: BestResult, condition = 'No run yet') =>
  ({ stage, state, label, next, result, condition })

export const SESSION_CASES: SessionCase[] = [
  { name: 'no session', inputs: { ...base, session: null, preflight: undefined },
    step: null,
    expected: want('import', 'active', 'Import', 'Import photos', 'none', 'No session yet') },
  { name: 'session loading', inputs: { ...base, session: undefined, preflight: undefined },
    step: null,
    expected: want('import', 'unknown', 'Unknown', 'Waiting for session data', 'none', 'Loading…') },
  { name: 'jobs failed to load', inputs: { ...base, jobs: undefined }, errors: ['/jobs/'],
    step: 'Could not load',
    expected: want('align', 'unknown', 'Unknown', 'Waiting for session data', 'map', 'Could not load') },
  { name: 'preflight loading', inputs: { ...base, preflight: undefined },
    step: 'Loading…',
    expected: want('align', 'unknown', 'Unknown', 'Waiting for session data', 'frames') },
  { name: 'preflight failed to load', inputs: { ...base, preflight: undefined }, errors: ['/reconstruction/preflight/4'],
    step: 'Could not load',
    expected: want('align', 'unknown', 'Unknown', 'Waiting for session data', 'frames') },
  { name: 'tools loading', inputs: { ...base, tools: undefined },
    step: 'Loading…',
    expected: want('align', 'unknown', 'Unknown', 'Waiting for session data', 'map') },
  { name: 'no frames', inputs: { ...base, session: { photo_count: 0, usable_count: 0 }, preflight: preflight('no', 0) },
    step: 'Next: import photos',
    expected: want('import', 'active', 'Import', 'Import photos', 'none', 'No photos') },
  { name: 'importing', inputs: { ...base, session: { photo_count: 0, usable_count: 0 }, importing: { processed: 12, total: 75 }, preflight: preflight('no', 0) },
    step: 'Now: importing, 12 of 75',
    expected: want('import', 'active', 'Import', 'Watch the import', 'none', 'Importing, 12 of 75') },
  { name: 'no usable frames', inputs: { ...base, session: { photo_count: 32, usable_count: 0 }, preflight: preflight('no', 0) },
    step: 'Next: review photos',
    expected: want('review', 'blocked', 'Blocked', 'Review photos', 'frames', 'No usable photos') },
  { name: 'ready to run', inputs: base,
    step: 'Next: start a run',
    expected: want('align', 'active', 'Align', 'Start a run', 'map') },
  { name: 'no local tools, but a remote worker', inputs: { ...base, tools: tools(false, false, true) },
    step: 'Next: start a run',
    expected: want('align', 'active', 'Align', 'Start a run', 'map') },
  { name: 'ready, frames without footprints', inputs: { ...base, preflight: preflight('yes', 0) },
    step: 'Next: start a run',
    expected: want('align', 'active', 'Align', 'Start a run', 'frames') },
  { name: 'preflight caution', inputs: { ...base, preflight: preflight('caution') },
    step: 'Next: check the photos',
    expected: want('align', 'needs_review', 'Needs review', 'Check the photos', 'map') },
  { name: 'preflight no', inputs: { ...base, preflight: preflight('no') },
    step: 'Next: check the photos',
    expected: want('align', 'needs_review', 'Needs review', 'Check the photos', 'map') },
  { name: 'COLMAP missing', inputs: { ...base, tools: tools(false, false) },
    step: 'Next: install COLMAP',
    expected: want('align', 'blocked', 'Blocked', 'Install COLMAP', 'map') },
  { name: 'queued', inputs: { ...base, jobs: [run(3, 'pending', '')] },
    step: 'Now: queued',
    expected: want('align', 'active', 'Align', 'Watch progress', 'map', 'Queued') },
  { name: 'training', inputs: { ...base, jobs: [run(3, 'running_gsplat', 'training')] },
    step: 'Now: training, 40%',
    expected: want('train', 'active', 'Train', 'Watch progress', 'map', 'Training, 40%') },
  { name: 'remote run', inputs: { ...base, jobs: [run(3, 'running_remote', 'remote worker')], tools: tools(false, false) },
    step: 'Now: remote worker, 40%',
    expected: want('align', 'active', 'Align', 'Watch progress', 'map', 'Remote worker, 40%') },
  { name: 'cancelling', inputs: { ...base, jobs: [run(3, 'cancelling', 'cancelling')] },
    step: 'Now: cancelling, 40%',
    expected: want('align', 'active', 'Align', 'Wait for the run to stop', 'map', 'Cancelling, 40%') },
  { name: 'cancelled', inputs: { ...base, jobs: [run(3, 'cancelled', 'cancelled')] },
    step: 'Next: start a run',
    expected: want('align', 'active', 'Align', 'Start a run', 'map') },
  { name: 'archived', inputs: { ...base, jobs: [run(3, 'archived')] },
    step: 'Next: start a run',
    expected: want('align', 'active', 'Align', 'Start a run', 'map') },
  { name: 'failed', inputs: { ...base, jobs: [run(3, 'failed', 'training')] },
    step: 'Run 3 failed',
    expected: want('align', 'failed', 'Failed', 'Check the failed run', 'map', 'Last run failed') },
  { name: 'complete then a newer failure', inputs: { ...base, jobs: [run(3, 'complete'), run(5, 'failed')], exported: true },
    step: 'Run 5 failed',
    expected: want('align', 'failed', 'Failed', 'Check the failed run', 'scene', 'Last run failed') },
  { name: 'complete then a newer cancel', inputs: { ...base, jobs: [run(3, 'complete'), run(5, 'cancelled')] },
    step: 'Next: open the scene',
    expected: want('view', 'active', 'View', 'Open the scene', 'scene', 'Scene ready') },
  { name: 'complete, nothing exported', inputs: { ...base, jobs: [run(3, 'complete')] },
    step: 'Next: open the scene',
    expected: want('view', 'active', 'View', 'Open the scene', 'scene', 'Scene ready') },
  { name: 'complete and exported', inputs: { ...base, jobs: [run(3, 'complete')], exported: true },
    step: null,
    expected: want('view', 'finished', 'Finished', 'Open the scene', 'scene', 'Scene ready') },
  { name: 'alignment only, no splat trainer', inputs: { ...base, jobs: [run(3, 'complete', 'colmap_only')], tools: tools(true, false) },
    step: 'Next: install a splat trainer',
    expected: want('train', 'blocked', 'Blocked', 'Install a splat trainer', 'map', 'Camera positions only') },
  { name: 'alignment only, trainer available', inputs: { ...base, jobs: [run(3, 'complete', 'colmap_only')] },
    step: 'Next: run again',
    expected: want('train', 'active', 'Train', 'Run again', 'map', 'Camera positions only') },
]

/** No screen can supply this yet, so only the function is asserted. */
export const STALE_CASE: SessionCase = {
  name: 'stale result',
  inputs: { ...base, jobs: [run(3, 'complete')], exported: true, stale: true },
  expected: want('align', 'stale', 'Stale', 'Run again', 'scene', 'Scene ready'),
}

/** The API as session 4 in the given state. */
export function sessionApi({ inputs, errors = [] }: SessionCase) {
  const reply = (path: string, body: unknown) => {
    if (errors.includes(path)) return jsonResponse({ detail: 'boom' }, 500)
    return body === undefined ? new Promise<Response>(() => {}) : jsonResponse(body)
  }
  const jobs = inputs.jobs?.map((job) => ({
    session_id: 4, preset: 'quick', step: '', progress_pct: 40, frames_used: 25,
    started_at: null, completed_at: null, error_msg: null, ...job,
  }))
  const exported = inputs.exported ? 'complete' : null
  return (url: string): Response | Promise<Response> => {
    const path = url.split('?')[0]!
    if (path === '/sessions') return jsonResponse(inputs.session === null ? [] : [{ id: 4, name: 'Roof', photo_count: 0, usable_count: 0 }])
    if (path === '/sessions/4') return reply(path, inputs.session && { id: 4, name: 'Roof', ...inputs.session })
    if (asksForRuns(path)) return reply(path, jobs)
    if (path === '/jobs/queue') return jsonResponse([])
    if (path === '/coverage/results') return jsonResponse(inputs.coverage ?? null)
    if (path === '/system/resources') {
      return reply(path, inputs.tools && {
        cpu_pct: 0, ram_used_gb: 0, ram_total_gb: 1, disk_used_gb: 0, disk_total_gb: 1,
        tools: [], workflows: [], ...inputs.tools,
        accelerator: { description: 'CPU', device: 'cpu', ...inputs.tools.accelerator },
      })
    }
    if (path === '/reconstruction/preflight/4') return reply(path, inputs.preflight)
    if (path.endsWith('/ortho/status')) return jsonResponse({ ortho_status: exported })
    if (path.endsWith('/mesh/status')) return jsonResponse({ mesh_status: null })
    if (path.endsWith('/flythrough/status')) return jsonResponse({ flythrough_status: null })
    if (path === '/images') return jsonResponse([])
    if (path === '/sessions/4/progress') return jsonResponse(inputs.importing ? { ...inputs.importing, status: 'running' } : { processed: 0, total: 0, status: 'unknown' })
    if (path === '/sessions/4/quick-report') {
      return jsonResponse({
        safe_to_reconstruct: 'yes', recommended_action: 'Proceed with full reconstruction',
        total_frames: 32, usable_frames: 25, gps_completeness_pct: 100, timestamp_completeness_pct: 100,
        blur_pct: 0, blurry_frames: 7, exposure_issue_pct: 0, estimated_overlap_pct: null, warnings: [],
      })
    }
    return jsonResponse(null)
  }
}
