// level: unit; area: frontend-shared
import { describe, expect, it } from 'vitest'
import { photosInRun, runUse, runSummary } from './runSelection'

const photos = [{ id: 1, usable: true }, { id: 2, usable: true }, { id: 3, usable: false }, { id: 4, usable: null }]

describe('which photos a run uses', () => {
  it('takes every usable photo when nothing is ticked', () => {
    expect(photosInRun(photos, new Set())).toBe(2)
    expect(runUse(photos[0]!, new Set())).toEqual({ used: true })
    expect(runUse(photos[2]!, new Set())).toEqual({ used: false, reason: 'it is marked Skip' })
  })

  it('takes only the ticked ones once any is ticked', () => {
    expect(photosInRun(photos, new Set([2]))).toBe(1)
    expect(runUse(photos[0]!, new Set([2]))).toEqual({ used: false, reason: 'other photos are ticked For reconstruction and this one is not' })
    expect(runUse(photos[1]!, new Set([2]))).toEqual({ used: true })
  })

  it('leaves out a ticked photo that is not usable', () => {
    expect(photosInRun(photos, new Set([3]))).toBe(0)
    expect(runUse(photos[2]!, new Set([3]))).toEqual({ used: false, reason: 'it is marked Skip' })
  })

  it('says the number in one sentence', () => {
    expect(runSummary(photos, new Set())).toBe('A run will use 2 photos: every one marked usable.')
    expect(runSummary(photos, new Set([1, 3]))).toBe('A run will use 1 photo: the ones ticked For reconstruction that are also usable.')
    expect(runSummary([{ id: 1, usable: false }], new Set())).toBe('A run will use 0 photos: every one marked usable.')
  })
})
