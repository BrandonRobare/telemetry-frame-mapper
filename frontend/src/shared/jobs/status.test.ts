import { describe, expect, it } from 'vitest'
import {
  RECONSTRUCTION_ACTIVITY_LABELS,
  RECONSTRUCTION_STATUS_BADGES,
  formatDuration,
  isLiveJobStatus,
  reconstructionStatusBadge,
} from './status'

describe('isLiveJobStatus', () => {
  it('is true only while work is queued or running', () => {
    expect(['pending', 'running'].every(isLiveJobStatus)).toBe(true)
    expect(['complete', 'completed', 'failed', 'cancelled', 'toString', null, undefined].some(isLiveJobStatus)).toBe(false)
  })
})

describe('reconstructionStatusBadge', () => {
  it('labels known statuses and shows an unknown one as it is', () => {
    expect(reconstructionStatusBadge('running_remote')).toEqual({ label: 'Remote', kind: 'plain' })
    expect(reconstructionStatusBadge('archived').label).toBe('Archived')
    expect(reconstructionStatusBadge('running')).toEqual({ label: 'running', kind: 'plain' })
  })
})

describe('reconstruction status vocabulary', () => {
  it('has a label and a sign for every status, including the remote worker', () => {
    expect(Object.keys(RECONSTRUCTION_ACTIVITY_LABELS)).toEqual(Object.keys(RECONSTRUCTION_STATUS_BADGES))
    for (const { label, kind } of Object.values(RECONSTRUCTION_STATUS_BADGES)) {
      expect(label && kind).toBeTruthy()
    }
    expect(RECONSTRUCTION_ACTIVITY_LABELS.running_remote).toBe('Remote worker')
  })
})

describe('formatDuration', () => {
  it.each([
    ['00:00:59', '59 s'], ['00:01:20', '1 min'], ['00:09:31', '10 min'], ['00:59:40', '1 h'], ['05:07:10', '5 h 7 min'],
  ])('says %s as %s', (time, words) => {
    expect(formatDuration('2026-01-01T00:00:00Z', `2026-01-01T${time}Z`)).toBe(words)
  })
})
