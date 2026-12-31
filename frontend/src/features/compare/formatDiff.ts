import type { ComparisonCell, ComparisonDiff } from '../../types/api'
import { formatDay } from '../../shared/utils/day'

export function visibleComparisonCells(
  diff: ComparisonDiff | null | undefined,
  showNew: boolean,
  showRemoved: boolean,
): ComparisonCell[] {
  if (!diff) return []
  return [
    ...(showNew ? diff.new : []),
    ...(showRemoved ? diff.removed : []),
  ]
}

export function formatComparisonSummary(diff: ComparisonDiff | null | undefined): string {
  if (!diff) return 'Compare two runs, or open a saved comparison.'
  const newCount = diff.summary.new_count.toLocaleString()
  const removedCount = diff.summary.removed_count.toLocaleString()
  return `Possible change: ${newCount} new · ${removedCount} removed`
}

const SOURCES = { splat: 'splat centres of both dates', sparse: 'sparse points of both dates' }

export function formatComparisonDates(diff: ComparisonDiff): string {
  const source = diff.point_source ? `compares the ${SOURCES[diff.point_source]}` : 'source not recorded'
  const [before, after] = [diff.captured_a, diff.captured_b].map((day) => day ? `on ${formatDay(day)}` : 'on an unknown date')
  return `Captured ${before} and ${after} · ${source}`
}

/** Added and removed differ in shape as well as colour. */
export const CELL_MARKS = { new: 'h0', removed: 'm-4-4 8 8m0-8-8 8' }

/** The cells seen from above, as one path for each kind: two scenes can differ in more than a
    hundred thousand. Those above each other are one mark. */
export function markPaths(cells: ComparisonCell[], width: number, height: number): Record<keyof typeof CELL_MARKS, string> {
  let [west, east, south, north] = [Infinity, -Infinity, Infinity, -Infinity]
  for (const { x, y } of cells) {
    west = Math.min(west, x)
    east = Math.max(east, x)
    south = Math.min(south, y)
    north = Math.max(north, y)
  }
  const marks = { new: new Set<string>(), removed: new Set<string>() }
  for (const { type, x, y } of cells) {
    const kind = type === 'new' ? 'new' : 'removed'
    const right = Math.round(((x - west) / (east - west || 1) * 0.92 + 0.04) * width)
    const down = Math.round((0.96 - (y - south) / (north - south || 1) * 0.92) * height)
    marks[kind].add(`M${right} ${down}${CELL_MARKS[kind]}`)
  }
  return { new: [...marks.new].join(''), removed: [...marks.removed].join('') }
}
