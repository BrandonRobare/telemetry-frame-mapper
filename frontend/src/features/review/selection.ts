/* Which photos a change applies to. It lives in the browser and is not what a run takes: that is
   `usable` and the ticks "For reconstruction". */

export interface Selection {
  ids: ReadonlySet<number>
  /** The photo shown large, and the one the keyboard is on. */
  current: number | null
  /** Where a range starts. */
  anchor: number | null
  /** The place of `current`, for when a filter or a change takes it out of view. */
  at: number
  /** Nothing is selected because someone wanted it so. */
  cleared: boolean
}

export const START: Selection = { ids: new Set(), current: null, anchor: null, at: 0, cleared: false }

/** What is selected of the photos in view, in their order. A hidden photo is never changed. */
export function inView(s: Selection, order: number[]): { ids: number[]; current: number | null } {
  const current = s.current !== null && order.includes(s.current)
    ? s.current
    : order[Math.min(s.at, order.length - 1)] ?? null
  const ids = order.filter((id) => s.ids.has(id))
  // The photo that took the place of the one that went.
  return { ids: ids.length || s.cleared || current === null ? ids : [current], current }
}

/** A click or an arrow key: this photo alone, all from the anchor to it, or it as well. */
export function choose(s: Selection, order: number[], id: number, how: 'one' | 'range' | 'toggle' = 'one'): Selection {
  const at = order.indexOf(id)
  const before = inView(s, order)
  const moved = { current: id, at, cleared: false }
  if (how === 'one') return { ...moved, ids: new Set([id]), anchor: id }
  if (how === 'range') {
    const from = Math.max(0, order.indexOf(s.anchor ?? before.current ?? id))
    const range = order.slice(Math.min(from, at), Math.max(from, at) + 1)
    return { ...moved, ids: new Set(range), anchor: order[from]! }
  }
  const ids = new Set(before.ids)
  if (!ids.delete(id)) ids.add(id)
  return { ...moved, ids, anchor: id, cleared: ids.size === 0 }
}

/** Several at once. The photo shown large stays. */
export const chooseAll = (s: Selection, order: number[], ids: number[]): Selection =>
  ({ ...s, current: inView(s, order).current, ids: new Set(ids), cleared: ids.length === 0 })

export const clear = (s: Selection): Selection => ({ ...s, ids: new Set(), cleared: true })
