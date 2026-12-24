import { describe, expect, it } from 'vitest'
import {
  RECONSTRUCTION_ACTIVITY_LABELS,
  RECONSTRUCTION_STATUS_BADGES,
  formatDuration,
  isLiveJobStatus,
  jobEta,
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
  it('shows seconds below a minute, then minutes and seconds', () => {
    expect(formatDuration('2026-01-01T00:00:00Z', '2026-01-01T00:00:59Z')).toBe('59s')
    expect(formatDuration('2026-01-01T00:00:00Z', '2026-01-01T01:02:00Z')).toBe('62m 0s')
  })
})

describe('jobEta', () => {
  const job = { started_at: new Date(Date.now() - 600_000).toISOString(), progress_pct: 50 }

  it('estimates only a job that is still being worked on', () => {
    expect(jobEta({ ...job, status: 'running_colmap' })).toBe('~10 min remaining')
    for (const status of ['failed', 'cancelled', 'complete', 'archived', 'cancelling'] as const) {
      expect(jobEta({ ...job, status })).toBeNull()
    }
  })
})
