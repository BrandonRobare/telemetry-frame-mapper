// level: unit; area: ingest-import
import { expect, it } from 'vitest'
import { choose, chooseAll, clear, inView, START } from './selection'

const all = [1, 2, 3, 4, 5]

it('starts with the first photo', () => {
  expect(inView(START, all)).toEqual({ ids: [1], current: 1 })
  expect(inView(START, [])).toEqual({ ids: [], current: null })
})

it('selects one, a range from it in both directions, and single ones as well', () => {
  let s = choose(START, all, 3)
  expect(inView(s, all)).toEqual({ ids: [3], current: 3 })
  s = choose(s, all, 5, 'range')
  expect(inView(s, all)).toEqual({ ids: [3, 4, 5], current: 5 })
  s = choose(s, all, 1, 'range')
  expect(inView(s, all)).toEqual({ ids: [1, 2, 3], current: 1 })
  s = choose(s, all, 5, 'toggle')
  expect(inView(s, all)).toEqual({ ids: [1, 2, 3, 5], current: 5 })
  s = choose(s, all, 2, 'toggle')
  expect(inView(s, all).ids).toEqual([1, 3, 5])
})

it('counts the first photo when a range or a second photo is the first thing chosen', () => {
  expect(inView(choose(START, all, 3, 'range'), all).ids).toEqual([1, 2, 3])
  expect(inView(choose(START, all, 3, 'toggle'), all).ids).toEqual([1, 3])
})

it('stays empty once cleared, and once the last photo was taken out', () => {
  expect(inView(clear(choose(START, all, 3)), all)).toEqual({ ids: [], current: 3 })
  expect(inView(choose(choose(START, all, 3), all, 3, 'toggle'), all).ids).toEqual([])
})

it('leaves out what the filter hides, and goes on with the photo that took its place', () => {
  const s = chooseAll(choose(START, all, 4), all, [2, 4])
  expect(inView(s, [1, 2, 3, 5])).toEqual({ ids: [2], current: 5 })
  expect(inView(choose(START, all, 4), [1, 2, 3, 5])).toEqual({ ids: [5], current: 5 })
  expect(inView(choose(START, all, 5), [1, 2])).toEqual({ ids: [2], current: 2 })
  expect(inView(s, all).ids).toEqual([2, 4])
})
