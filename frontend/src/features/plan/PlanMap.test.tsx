import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import PlanMap from './PlanMap'

beforeEach(() => {
  // Leaflet runs for real, on a map of this size.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1000)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(700)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

// 222 m from south to north.
const LANES = { type: 'LineString', coordinates: [[-81, 40], [-81, 40.002]] }

/** From where to where the lane is drawn, in pixels from the top of the map. */
const drawn = () => document.querySelector('.leaflet-overlay-pane path')!.getAttribute('d')!.match(/-?\d+/g)!.map(Number)

it('goes to a plan that was not drawn on it, and stays where it is for one that was', () => {
  const { rerender } = render(<PlanMap lanesGeoJSON={LANES} fit={false} onPolygonDrawn={() => {}} />)
  const [, from, , to] = drawn()
  expect(from).toBe(to)

  rerender(<PlanMap lanesGeoJSON={LANES} fit onPolygonDrawn={() => {}} />)
  const [, bottom, , top] = drawn()
  expect(bottom! - top!).toBeGreaterThan(300)
  expect(top).toBeGreaterThan(0)
  expect(bottom).toBeLessThan(700)
})
