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
    expect(reconstructionStatusBadge('running_remote')).toEqual({ label: 'Remote', color: 'terracotta' })
    expect(reconstructionStatusBadge('archived').label).toBe('Archived')
    expect(reconstructionStatusBadge('running')).toEqual({ label: 'running', color: 'muted' })
  })
})

describe('reconstruction status vocabulary', () => {
  it('has a label and colour for every status, including the remote worker', () => {
    expect(Object.keys(RECONSTRUCTION_ACTIVITY_LABELS)).toEqual(Object.keys(RECONSTRUCTION_STATUS_BADGES))
    for (const { label, color } of Object.values(RECONSTRUCTION_STATUS_BADGES)) {
      expect(label && color).toBeTruthy()
    }
    expect(RECONSTRUCTION_ACTIVITY_LABELS.running_remote).toBe('Remote worker')
  })
})

describe('formatDuration', () => {
  it('shows seconds, then minutes, then hours', () => {
    expect(formatDuration('2026-01-01T00:00:00Z', '2026-01-01T00:00:59Z')).toBe('59s')
    expect(formatDuration('2026-01-01T00:00:00Z', '2026-01-01T00:59:59Z')).toBe('59m 59s')
    expect(formatDuration('2026-01-01T00:00:00Z', '2026-01-01T05:07:30Z')).toBe('5h 7m')
  })
})
