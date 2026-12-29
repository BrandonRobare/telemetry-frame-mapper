import { describe, expect, it } from 'vitest'
import type { ComparisonDiff } from '../../types/api'
import { formatComparisonDates, formatComparisonSummary, normalizeCellsForOverlay, visibleComparisonCells } from './formatDiff'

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
    expect(formatComparisonDates(diff)).toBe('Captured 2026-06-01 → 2026-06-09 · compares the splat centres of both dates')
    expect(formatComparisonDates({ ...diff, captured_a: null, point_source: null }))
      .toBe('Captured on an unknown date → 2026-06-09 · source not recorded')
  })

  it('filters visible layers', () => {
    expect(visibleComparisonCells(diff, true, false)).toEqual(diff.new)
    expect(visibleComparisonCells(diff, false, true)).toEqual(diff.removed)
    expect(visibleComparisonCells(diff, false, false)).toEqual([])
  })

  it('normalizes cells into overlay coordinates', () => {
    const normalized = normalizeCellsForOverlay([...diff.new, ...diff.removed])
    expect(normalized).toHaveLength(2)
    expect(normalized[0]!.overlayX).toBeGreaterThanOrEqual(4)
    expect(normalized[0]!.overlayX).toBeLessThanOrEqual(96)
    expect(normalized[1]!.overlayY).toBeGreaterThanOrEqual(4)
    expect(normalized[1]!.overlayY).toBeLessThanOrEqual(96)
  })
})
