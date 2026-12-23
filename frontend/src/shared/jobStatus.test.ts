import { describe, expect, it } from 'vitest'
import { isLiveJobStatus, reconstructionStatusBadge } from './jobStatus'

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
