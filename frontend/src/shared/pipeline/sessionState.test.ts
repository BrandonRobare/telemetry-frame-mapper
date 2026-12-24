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
