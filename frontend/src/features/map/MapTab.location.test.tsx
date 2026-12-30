// level: component; area: coverage-planning
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import MapTab from './MapTab'
import { asksForRuns, jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../../shared/stores/mapStore'

vi.mock('./LeafletMap', () => ({ default: ({ error, isLoading, points }: { error: Error | null; isLoading: boolean; points: { id: number }[] }) => <div data-testid="map">{error ? 'map failed' : isLoading ? 'loading' : `map ${points.map((p) => p.id).join()}`}</div> }))
vi.mock('./SessionSidebar', () => ({ default: () => <aside>sidebar</aside> }))
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedSessionId: null, requestedTab: null }) })

const NO_GPS = [{ id: 1, latitude: null, longitude: null }]
const GPS = [{ id: 1, latitude: 10, longitude: 20 }, { id: 2, latitude: null, longitude: null }]

interface Api { images?: unknown; footprints?: unknown[]; progress?: string; jobs?: unknown[]; imageStatus?: number }

function show({ images = NO_GPS, footprints = [], progress = 'unknown', jobs = [], imageStatus = 200 }: Api = {}) {
  mockApi((url) => {
    if (url === '/sessions/4') return jsonResponse({ id: 4, name: 'S', photo_count: 2, usable_count: 2 })
    if (url === '/sessions/4/progress') return jsonResponse({ status: progress, processed: 0, total: 2 })
    if (url.startsWith('/footprints?')) return jsonResponse(footprints)
    if (url.startsWith('/images?')) {
      if (images === 'pending') return new Promise<Response>(() => {})
      return jsonResponse(images, imageStatus)
    }
    if (asksForRuns(url)) return jsonResponse(jobs)
    return jsonResponse(null)
  })
  useMapStore.setState({ selectedSessionId: 4 })
  renderWithQuery(<MapTab />)
}

const NONE = 'No photo in this session has a location'

it('replaces the map when no photo has a location, and offers what helps', async () => {
  show()
  expect(await screen.findByText(NONE)).toBeTruthy()
  expect(screen.queryByTestId('map')).toBeNull()
  expect(screen.getByText('sidebar')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Open 3D' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Open GPS Sync' }))
  expect(useMapStore.getState().requestedTab).toBe('gps-sync')
  await userEvent.click(screen.getByRole('button', { name: 'Open Frames' }))
  expect(useMapStore.getState().requestedTab).toBe('review')
})

it('offers the 3D scene when there is one', async () => {
  show({ jobs: [{ id: 3, session_id: 4, status: 'complete', step: 'done' }] })
  await userEvent.click(await screen.findByRole('button', { name: 'Open 3D' }))
  expect(useMapStore.getState().requestedTab).toBe('splat')
})

it('does not decide while the photos are loading', async () => {
  show({ images: 'pending' })
  await waitFor(() => expect(screen.getByTestId('map').textContent).toBe('loading'))
  expect(screen.queryByText(NONE)).toBeNull()
})

it('does not decide during an import', async () => {
  show({ progress: 'running' })
  expect(await screen.findByText(/Importing/)).toBeTruthy()
  expect(screen.getByTestId('map')).toBeTruthy()
  expect(screen.queryByText(NONE)).toBeNull()
})

it('shows an error, not a missing location, when the request fails', async () => {
  show({ images: { detail: 'boom' }, imageStatus: 500 })
  await waitFor(() => expect(screen.getByTestId('map').textContent).toBe('map failed'))
  expect(screen.queryByText(NONE)).toBeNull()
})

it('keeps the map for photos with GPS but no footprint, and says so', async () => {
  show({ images: GPS })
  expect(await screen.findByText(/1 photo has a location but no map footprint/)).toBeTruthy()
  expect(screen.getByTestId('map').textContent).toBe('map 1')
  expect(screen.queryByText(NONE)).toBeNull()
})

it('draws points only for the photos without a footprint', async () => {
  show({ images: [GPS[0], { id: 2, latitude: 10, longitude: 21 }], footprints: [{ id: 9, image_id: 1, geom_geojson: null }] })
  expect(await screen.findByText(/1 photo has a location but no map footprint/)).toBeTruthy()
  expect(screen.getByTestId('map').textContent).toBe('map 2')
})
