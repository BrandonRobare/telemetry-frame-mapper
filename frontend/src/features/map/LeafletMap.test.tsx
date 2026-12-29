// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import type { LatLngBounds } from 'leaflet'
import LeafletMapView from './LeafletMap'
import { ErrorBoundary } from '../../ErrorBoundary'
import { useMapStore } from '../../shared/stores/mapStore'
import type { CoverageResult, Footprint } from '../../types/api'

const { fitBounds, panInside } = vi.hoisted(() => ({ fitBounds: vi.fn(), panInside: vi.fn() }))

vi.mock('react-leaflet', () => ({
  MapContainer: ({ children }: { children: React.ReactNode }) => <div data-testid="map">{children}</div>,
  TileLayer: () => null,
  ZoomControl: () => null,
  GeoJSON: () => <div data-testid="geojson" />,
  CircleMarker: ({ center }: { center: [number, number] }) => <div data-testid="point">{center.join()}</div>,
  useMap: () => ({ fitBounds, panInside }),
}))

const coverage: CoverageResult = {
  id: 1,
  target_area_id: 7,
  session_ids: '1',
  covered_area_m2: 75,
  coverage_pct: 75,
  gap_geojson: '{not valid JSON',
  overlap_geojson: null,
}

afterEach(() => {
  cleanup()
  fitBounds.mockClear()
  panInside.mockClear()
  useMapStore.setState({
    selectedSessionId: null,
    activeLayers: { footprints: true, coverage: true, slope: false },
  })
})

describe('LeafletMap malformed coverage geometry', () => {
  it.each([
    '{not valid JSON',
    '{"type":"Point","coordinates":["not-a-number",null]}',
  ])('skips an unrenderable coverage-gap overlay without firing the root ErrorBoundary', (gapGeoJSON) => {
    render(
      <ErrorBoundary>
        <LeafletMapView
          footprints={[]}
          coverage={{ ...coverage, gap_geojson: gapGeoJSON }}
          slopeOverlay={null}
          isLoading={false}
          error={null}
        />
      </ErrorBoundary>,
    )

    expect(screen.getByTestId('map')).toBeTruthy()
    expect(screen.queryByText('Render error. Check console for details')).toBeNull()
    expect(screen.queryByTestId('geojson')).toBeNull()
  })
})

function footprint(id: number, lon: number): Footprint {
  return {
    id,
    image_id: id,
    geom_wkt: '',
    geom_geojson: JSON.stringify({
      type: 'Polygon',
      coordinates: [[[lon, 0], [lon + 1, 0], [lon + 1, 1], [lon, 1], [lon, 0]]],
    }),
    ground_width_m: 10,
    ground_height_m: 10,
    heading_estimated: false,
  }
}

function mapView(footprints: Footprint[]) {
  return (
    <LeafletMapView
      footprints={footprints}
      coverage={null}
      slopeOverlay={null}
      isLoading={false}
      error={null}
    />
  )
}

describe('LeafletMap auto-fit', () => {
  it('does not re-fit when a live poll appends another page of footprints', () => {
    useMapStore.setState({ selectedSessionId: 1 })
    const { rerender } = render(mapView([footprint(1, 0)]))
    expect(fitBounds).toHaveBeenCalledTimes(1)

    // mergeFootprintPage returns a brand-new array for every non-empty poll
    // page, so the map sees a fresh identity roughly every 1.5s during an
    // import. Re-fitting on those would yank the view away from an operator
    // who has panned or zoomed (#662).
    rerender(mapView([footprint(1, 0), footprint(2, 2)]))
    rerender(mapView([footprint(1, 0), footprint(2, 2), footprint(3, 4)]))

    expect(fitBounds).toHaveBeenCalledTimes(1)
  })

  it('fits again when a different session is selected', () => {
    useMapStore.setState({ selectedSessionId: 1 })
    const { rerender } = render(mapView([footprint(1, 0)]))
    expect(fitBounds).toHaveBeenCalledTimes(1)

    // Switching sessions changes the react-query key, so the new session's
    // footprints start out empty before its first page lands.
    act(() => {
      useMapStore.setState({ selectedSessionId: 2 })
    })
    rerender(mapView([]))
    rerender(mapView([footprint(9, 40)]))

    expect(fitBounds).toHaveBeenCalledTimes(2)
  })
})

describe('LeafletMap short footprint coordinates', () => {
  it('never fits bounds to a pair with a missing value', () => {
    // Three values per position leave an odd number of them after flattening.
    const odd = {
      ...footprint(1, 0),
      geom_geojson: JSON.stringify({
        type: 'Polygon',
        coordinates: [[[0, 0, 5], [1, 0, 5], [1, 1, 5], [0, 1, 5], [0, 0, 5]]],
      }),
    }
    useMapStore.setState({ selectedSessionId: 1 })
    render(mapView([odd]))

    expect(fitBounds).toHaveBeenCalled()
    expect(JSON.stringify(fitBounds.mock.calls[0]![0])).not.toContain('null')
  })
})

describe('zooming to footprints', () => {
  const ring = (lon: number, lat: number, ...height: number[]) =>
    [[lon, lat], [lon + 1, lat], [lon + 1, lat + 1], [lon, lat]].map((p) => [...p, ...height])
  const shaped = (geometry: object): Footprint => ({ ...footprint(1, 0), geom_geojson: JSON.stringify(geometry) })

  it.each<[string, object]>([
    ['a polygon with heights', { type: 'Polygon', coordinates: [ring(10, 20, 150)] }],
    ['a multipolygon', { type: 'MultiPolygon', coordinates: [[ring(10, 20)], [ring(30, 40)]] }],
  ])('frames %s, and pans to it when it is chosen', (_name, geometry) => {
    useMapStore.setState({ selectedSessionId: 1 })
    render(<LeafletMapView footprints={[shaped(geometry)]} coverage={null} slopeOverlay={null}
      isLoading={false} error={null} selected={1} />)
    const far = geometry && 'type' in geometry && geometry.type === 'MultiPolygon'
    const expected = far ? [[20, 10], [41, 31]] : [[20, 10], [21, 11]]

    expect(fitBounds).toHaveBeenCalledOnce()
    const bounds = fitBounds.mock.calls[0]![0] as LatLngBounds
    expect([bounds.getSouthWest(), bounds.getNorthEast()].map((p) => [p.lat, p.lng])).toEqual(expected)
    const centre = panInside.mock.calls[0]?.[0] as { lat: number; lng: number }
    expect([centre.lat, centre.lng]).toEqual([(expected[0]![0]! + expected[1]![0]!) / 2, (expected[0]![1]! + expected[1]![1]!) / 2])
  })
})

it('draws and fits photos that have no footprint', () => {
  useMapStore.setState({ selectedSessionId: 5 })
  render(
    <LeafletMapView
      footprints={[]} points={[{ id: 1, latitude: 35, longitude: -80 }, { id: 2, latitude: 36, longitude: -79 }]}
      coverage={null} slopeOverlay={null} isLoading={false} error={null}
    />,
  )
  expect(screen.getAllByTestId('point').map((point) => point.textContent)).toEqual(['35,-80', '36,-79'])
  expect(fitBounds.mock.calls[0]![0].toBBoxString()).toBe('-80,35,-79,36')
})
