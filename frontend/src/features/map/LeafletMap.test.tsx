// level: component; area: coverage-planning
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactElement } from 'react'
import type { Map as LeafletMap } from 'leaflet'
import LeafletMapView from './LeafletMap'
import type { MapPhoto } from './mapBehaviour'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, mockApi } from '../../test/api'
import { settingsFixture } from '../../test/settings'
import type { Footprint } from '../../types/api'

let width = 1000
beforeEach(() => {
  width = 1000
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(700)
  document.documentElement.dataset.reducedMotion = 'true'
  mockApi(() => jsonResponse(settingsFixture))
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useMapStore.setState({ syncedViewport: null })
})

const photo = (id: number, longitude: number) => ({ id, latitude: 36, longitude, used: true }) as MapPhoto
const footprint = (id: number, geometry: object | string): Footprint => ({
  id, image_id: id, geom_wkt: '', ground_width_m: 10, ground_height_m: 10, heading_estimated: false,
  geom_geojson: typeof geometry === 'string' ? geometry : JSON.stringify(geometry),
})
const ring = (lon: number, lat: number, ...height: number[]) =>
  [[lon, lat], [lon + 1, lat], [lon + 1, lat + 1], [lon, lat]].map((p) => [...p, ...height])

let map: LeafletMap | null = null
const onMap = (made: LeafletMap | null) => { map = made ?? map }
const NONE: never[] = []
const view = (over: Partial<Parameters<typeof LeafletMapView>[0]>) => (
  <LeafletMapView
    photos={NONE} footprints={NONE} chosen={undefined} onChoose={() => {}} importing={false}
    area={null} gaps={null} slope={undefined} follow={false} onMap={onMap} {...over}
  />
)
const draw = (ui: ReactElement) => {
  const client = new QueryClient()
  return render(ui, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> })
}
const where = () => {
  const { lat, lng } = map!.getCenter()
  return [lat.toFixed(2), lng.toFixed(2), map!.getZoom()].join()
}

it.each<[string, object, [number, number][]]>([
  ['a polygon with heights', { type: 'Polygon', coordinates: [ring(10, 20, 150)] }, [[20, 10], [21, 11]]],
  ['a multipolygon', { type: 'MultiPolygon', coordinates: [[ring(10, 20)], [ring(30, 40)]] }, [[20, 10], [41, 31]]],
])('shows all of %s', (_name, geometry, corners) => {
  draw(view({ footprints: [footprint(1, geometry)] }))
  expect(map!.getBounds().contains(corners)).toBe(true)
})

it('is moved to the photos once: more of them keep coming in during an import (#662)', () => {
  const { rerender } = draw(view({ photos: [photo(1, 10)] }))
  expect(where()).toContain('36.00,10.00')
  act(() => { map!.setView([50, 50], 9) })
  rerender(view({ photos: [photo(1, 10), photo(2, 12)], footprints: [footprint(1, { type: 'Polygon', coordinates: [ring(10, 20)] })] }))
  expect(where()).toBe('50.00,50.00,9')
})

it('waits for a size before it moves to the photos', () => {
  width = 0
  draw(view({ photos: [photo(1, 10)] }))
  expect(where()).toBe('39.50,-98.35,4')
  width = 1000
  act(() => { map!.invalidateSize({ animate: false }) })
  expect(where()).toContain('36.00,10.00')
})

it('keeps a chosen photo clear of the panels', () => {
  const photos = [photo(1, 10), photo(2, 10.01)]
  const { rerender } = draw(view({ photos }))
  act(() => { map!.setView([36, 10], 15) })
  rerender(view({ photos, chosen: photos[1] }))
  // The card covers 300 pixels at the right.
  expect(map!.latLngToContainerPoint([36, 10.01]).x).toBeLessThanOrEqual(1000 - 312)
})

it.each(['{not valid JSON', '{"type":"Point","coordinates":["not-a-number",null]}'])('leaves out a shape that cannot be drawn: %s', (shape) => {
  draw(view({ gaps: shape, area: shape, importing: true, footprints: [footprint(1, shape)] }))
  expect(document.querySelectorAll('.leaflet-overlay-pane path')).toHaveLength(0)
})

it('follows the camera of the scene only beside it', () => {
  const look = (lat: number) => act(() => useMapStore.setState({ syncedViewport: { lat, lon: 7, zoom: 12, source: '3d' } }))
  const { rerender } = draw(view({}))
  look(40)
  expect(where()).toBe('39.50,-98.35,4')
  rerender(view({ follow: true }))
  look(41)
  expect(where()).toBe('41.00,7.00,12')
})
