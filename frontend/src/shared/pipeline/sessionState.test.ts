// level: unit; area: frontend-shared
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { conditionOf, CONDITIONS, describeState, deriveSessionState, sessionCondition, shortStep, STAGES_BY_SOURCE, type SessionInputs } from './stages'
import { SESSION_CASES, STALE_CASE } from '../../test/sessionStates'

describe('deriveSessionState', () => {
  it.each([...SESSION_CASES, STALE_CASE])('$name', ({ inputs, expected: { condition, ...expected } }) => {
    const result = deriveSessionState(inputs as SessionInputs)
    expect({
      stage: result.stage,
      state: result.state,
      label: describeState(result),
      next: result.nextAction.label,
      result: result.result,
    }).toEqual(expected)
    const { session, jobs, importing } = inputs
    const runs = jobs && [...jobs].sort((a, b) => b.id - a.id).map((job) => ({ ...job, progress_pct: 40 }))
    // The function cannot tell a failed request from one on its way.
    if (condition !== 'Could not load') expect(sessionCondition({ source: 'drone', session, runs, importing })).toBe(condition)
    const states = Object.values(result.stages)
    expect(states.every((s) => s === 'done')).toBe(expected.state === 'finished')
  })

  it('takes its stage list from the capture source', () => {
    expect(deriveSessionState({ session: null }).stageList).toBe(STAGES_BY_SOURCE.drone)
    expect(Object.keys(STAGES_BY_SOURCE)).toEqual(['drone', 'tesla'])
  })
})

it.each([
  [undefined, 'unknown', 'Waiting for session data'],
  ['not_inspected', 'active', 'Inspect the clips'],
  ['pending', 'active', 'Watch the inspection'],
  ['running', 'active', 'Watch the inspection'],
  ['failed', 'failed', 'Inspect the clips again'],
  ['interrupted', 'failed', 'Inspect the clips again'],
  ['cancelled', 'active', 'Inspect the clips'],
  ['inspect_again', 'stale', 'Inspect the clips again'],
  ['unavailable', 'blocked', 'Open the clips'],
  ['complete', 'active', 'Look at the clips'],
] as const)('follows a Tesla session’s inspection, not its frames: %s', (inspection, state, label) => {
  const status = deriveSessionState({
    source: 'tesla', session: { photo_count: 0, usable_count: 0 }, jobs: [], inspection,
  })
  expect([status.state, status.nextAction.label, status.nextAction.tab]).toEqual([state, label, 'review'])
  expect(status.result).toBe(inspection === 'complete' ? 'frames' : 'none')
})

const driveIn = (measurement_state: string, window_saved = false, scene_possible = window_saved) => ({ measurement_state, window_saved, scene_possible })

it.each([
  [[], 'active', 'review', 'Look at the clips', 'review'],
  [[driveIn('not_measured')], 'active', 'review', 'Measure a drive', 'review'],
  [[driveIn('cancelled')], 'active', 'review', 'Measure a drive', 'review'],
  [[driveIn('running'), driveIn('complete', true)], 'active', 'review', 'Watch the measurement', 'review'],
  [[driveIn('failed')], 'failed', 'review', 'Measure the drive again', 'review'],
  [[driveIn('measure_again')], 'stale', 'review', 'Measure the drive again', 'review'],
  [[driveIn('failed'), driveIn('complete')], 'active', 'review', 'Choose a window', 'review'],
  [[driveIn('complete'), driveIn('failed', true)], 'active', 'align', 'Build a scene', 'reconstruct'],
  [[driveIn('complete', true, false)], 'active', 'review', 'Look at the clips', 'review'],
  [[driveIn('complete', true, false), driveIn('not_measured')], 'active', 'review', 'Measure a drive', 'review'],
  [[driveIn('complete', true, false), driveIn('complete', true)], 'active', 'align', 'Build a scene', 'reconstruct'],
])('leads a Tesla session from a measured drive to a window: %o', (drives, state, stage, label, tab) => {
  const status = deriveSessionState({
    source: 'tesla', session: { photo_count: 0, usable_count: 0 }, jobs: [], inspection: 'complete',
    drives: drives as SessionInputs['drives'],
  })
  expect([status.state, status.stage, status.nextAction.label, status.nextAction.tab]).toEqual([state, stage, label, tab])
})

it.each([
  [['pending'], 'active', 'train', 'Watch the build', 'reconstruct', 'frames'],
  [['running', 'complete'], 'active', 'train', 'Watch the build', 'reconstruct', 'scene'],
  [['failed'], 'failed', 'train', 'Check the failed build', 'reconstruct', 'frames'],
  [['interrupted', 'complete'], 'failed', 'train', 'Check the failed build', 'reconstruct', 'scene'],
  [['cancelled'], 'active', 'align', 'Build a scene', 'reconstruct', 'frames'],
  [['cancelled', 'complete'], 'active', 'view', 'Open the scene', 'splat', 'scene'],
  [['complete'], 'active', 'view', 'Open the scene', 'splat', 'scene'],
])('follows a Tesla session’s scene builds: %o', (states, state, stage, label, tab, result) => {
  const status = deriveSessionState({
    source: 'tesla', session: { photo_count: 0, usable_count: 0 }, jobs: [], inspection: 'complete',
    drives: [driveIn('complete', true)], scenes: states.map((s) => ({ state: s })),
  })
  expect([status.state, status.stage, status.nextAction.label, status.nextAction.tab, status.result])
    .toEqual([state, stage, label, tab, result])
})

it.each([
  [undefined, 'Loading…'],
  [[], 'No run yet'],
  [[{ status: 'pending', progress_pct: 0 }], 'Queued'],
  [[{ status: 'running', progress_pct: 62.7 }, { status: 'complete' }], 'Building the scene, 62%'],
  [[{ status: 'interrupted' }, { status: 'complete' }], 'Last run failed'],
  [[{ status: 'cancelled' }, { status: 'complete' }], 'Scene ready'],
])('says what a Tesla session has come to: %o', (runs, words) => {
  expect(sessionCondition({ source: 'tesla', session: { photo_count: 0, usable_count: 0 }, runs })).toBe(words)
})

// The server's session list goes through the same cases (test_session_list.py).
const CASES = JSON.parse(readFileSync(new URL('../../../../tests/session_states.json', import.meta.url), 'utf8')) as {
  name: string; source: 'drone' | 'tesla'; photos: number; usable: number; importing?: boolean
  runs: { status: string; step?: string }[]; state: keyof typeof CONDITIONS
}[]

it.each(CASES)('says the same as the server’s lists: $name', ({ source, photos, usable, runs, importing, state }) => {
  const input = { source, session: { photo_count: photos, usable_count: usable }, runs, importing: importing ? { processed: 0, total: 0 } : null }
  expect(conditionOf(input)).toBe(state)
  if (state !== 'running') expect(sessionCondition(input)).toBe(CONDITIONS[state].label)
})

// Every label a session can lead to, read from the source, so that a new one cannot be forgotten.
it('has a short form of every next step for a phone', () => {
  const source = readFileSync(new URL('./stages.ts', import.meta.url), 'utf8')
  const rules = source.slice(source.indexOf('const AFTER_INSPECTION'), source.indexOf('const SHORT_STEPS'))
  const labels = [...rules.matchAll(/'([A-Z][a-z]+ [a-zA-Z0-9 ]+)'/g)].map((m) => m[1]!)
  expect(labels).toContain('Run again')
  expect(labels.filter((label) => shortStep(label).length > 16 && label !== 'Waiting for session data')).toEqual([])
})
