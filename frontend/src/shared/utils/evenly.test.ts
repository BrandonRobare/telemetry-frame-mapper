// level: unit; area: frontend-shared
import { expect, it } from 'vitest'
import { evenly } from './evenly'

it('takes the first, the last and some between', () => {
  const all = Array.from({ length: 71 }, (_, i) => i)
  expect(evenly(all, 5)).toEqual([0, 18, 35, 53, 70])
  expect(evenly(all.slice(0, 5), 5)).toEqual([0, 1, 2, 3, 4])
  expect(evenly([], 5)).toEqual([])
})
