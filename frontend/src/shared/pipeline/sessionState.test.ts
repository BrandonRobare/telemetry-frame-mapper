// level: unit; area: frontend-shared
import { describe, expect, it } from 'vitest'
import { describeState, deriveSessionState, STAGES_BY_SOURCE, type SessionInputs } from './stages'
import { SESSION_CASES, STALE_CASE } from '../../test/sessionStates'

describe('deriveSessionState', () => {
  it.each([...SESSION_CASES, STALE_CASE])('$name', ({ inputs, expected }) => {
    const result = deriveSessionState(inputs as SessionInputs)
    expect({
      stage: result.stage,
      state: result.state,
      label: describeState(result),
      next: result.nextAction.label,
      result: result.result,
    }).toEqual(expected)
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

const driveIn = (measurement_state: string, window_saved = false) => ({ measurement_state, window_saved })

it.each([
  [[], 'active', 'review', 'Look at the clips', 'review'],
  [[driveIn('not_measured')], 'active', 'review', 'Measure a drive', 'review'],
  [[driveIn('cancelled')], 'active', 'review', 'Measure a drive', 'review'],
  [[driveIn('running'), driveIn('complete', true)], 'active', 'review', 'Watch the measurement', 'review'],
  [[driveIn('failed')], 'failed', 'review', 'Measure the drive again', 'review'],
  [[driveIn('measure_again')], 'stale', 'review', 'Measure the drive again', 'review'],
  [[driveIn('failed'), driveIn('complete')], 'active', 'review', 'Choose a window', 'review'],
  [[driveIn('complete'), driveIn('failed', true)], 'active', 'align', 'Build a scene', 'reconstruct'],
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
