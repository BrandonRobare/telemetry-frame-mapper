import { describe, expect, it } from 'vitest'
import type { ComparisonDiff } from '../../types/api'
import { formatDay } from '../../shared/utils/day'
import { formatComparisonDates, formatComparisonSummary, markPaths, visibleComparisonCells } from './formatDiff'

const diff: ComparisonDiff = {
  warning: 'w',
  captured_a: '2026-06-01',
  captured_b: '2026-06-09',
  point_source: 'splat',
  comparison: {
    session_a_id: 1,
    session_b_id: 2,
    reconstruction_a_id: 10,
    reconstruction_b_id: 11,
  },
  voxel_size_m: 1,
  utm_zone: '17N',
  summary: {
    a_cells: 2,
    b_cells: 2,
    new_count: 1,
    removed_count: 1,
  },
  new: [{ x: 10, y: 20, z: 0, size: 1, type: 'new' }],
  removed: [{ x: 30, y: 40, z: 0, size: 1, type: 'removed' }],
}

describe('comparison diff helpers', () => {
  it('formats summary counts', () => {
    expect(formatComparisonSummary(diff)).toBe('Possible change: 1 new · 1 removed')
  })

  it('names both dates and what was compared, or says that it is not known', () => {
    const [first, second] = [formatDay('2026-06-01'), formatDay('2026-06-09')]
    expect(formatComparisonDates(diff)).toBe(`Captured on ${first} and on ${second} · compares the splat centres of both dates`)
    expect(formatComparisonDates({ ...diff, captured_a: null, point_source: null }))
      .toBe(`Captured on an unknown date and on ${second} · source not recorded`)
  })

  it('filters visible layers', () => {
    expect(visibleComparisonCells(diff, true, false)).toEqual(diff.new)
    expect(visibleComparisonCells(diff, false, true)).toEqual(diff.removed)
    expect(visibleComparisonCells(diff, false, false)).toEqual([])
  })

  it('draws north up, inside the box, with a shape for each kind', () => {
    // The second one is 20 m east and 20 m north of the first.
    expect(markPaths([...diff.new, ...diff.removed], 1000, 500)).toEqual({ new: 'M40 480h0', removed: 'M960 20m-4-4 8 8m0-8-8 8' })
  })

  it('draws a cell above another once, and takes as many as two real scenes have', () => {
    const many = Array.from({ length: 200_000 }, (_, i) => ({ x: i % 100, y: 0, z: i, size: 1, type: 'new' as const }))
    expect(markPaths(many, 1000, 500).new.match(/M/g)).toHaveLength(100)
    expect(markPaths([], 1000, 500)).toEqual({ new: '', removed: '' })
  })
})
