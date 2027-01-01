import { describe, expect, it } from 'vitest'
import {
  RECONSTRUCTION_STATUS_BADGES,
  formatDuration,
  isLiveJobStatus,
  reconstructionStatusBadge,
  runDoing,
  stepText,
} from './status'

describe('isLiveJobStatus', () => {
  it('is true only while work is queued or running', () => {
    expect(['pending', 'running'].every(isLiveJobStatus)).toBe(true)
    expect(['complete', 'completed', 'failed', 'cancelled', 'toString', null, undefined].some(isLiveJobStatus)).toBe(false)
  })
})

describe('reconstructionStatusBadge', () => {
  it('labels known statuses and shows an unknown one as it is', () => {
    expect(reconstructionStatusBadge('running_remote')).toEqual({ label: 'Remote worker', kind: 'plain' })
    expect(reconstructionStatusBadge('archived').label).toBe('Archived')
    expect(reconstructionStatusBadge('running')).toEqual({ label: 'running', kind: 'plain' })
  })
})

describe('what a run is doing', () => {
  it('has words for every live status', () => {
    const live = Object.keys(RECONSTRUCTION_STATUS_BADGES).filter((status) => /^(pending|running|cancelling)/.test(status))
    expect(live).toHaveLength(5)
    for (const status of live) expect(runDoing({ status })).toBeTruthy()
    expect(runDoing({ status: 'running_colmap', step: 'writing workspace' })).toBe('Preparing the photos')
  })

  it.each([
    ['iter 775/1250', 'Iteration 775 of 1250'], ['bundle adjustment', 'Working out where each photo was taken'],
    ['training 1/1250', 'Iteration 1 of 1250'],
    ['loading COLMAP model', 'Loading the placed photos'],
    ['tidying up', 'Tidying up'],
  ])('says %s as %s', (step, words) => {
    expect(stepText(step)).toBe(words)
  })
})

describe('formatDuration', () => {
  it.each([
    ['00:00:59', '59 s'], ['00:01:20', '1 min'], ['00:09:31', '10 min'], ['00:59:40', '1 h'], ['05:07:10', '5 h 7 min'],
  ])('says %s as %s', (time, words) => {
    expect(formatDuration('2026-01-01T00:00:00Z', `2026-01-01T${time}Z`)).toBe(words)
  })
})
