// level: component; area: coverage-planning
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import MapTab from './MapTab'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'

beforeEach(() => { useMapStore.setState({ selectedSessionId: 4, sidebarOpen: true, requestedTab: null, targetSessionId: null }) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedSessionId: null, requestedTab: null, targetSessionId: null }) })

function api(count: number) {
  const footprints = Array.from({ length: count }, (_, i) => {
    const x = -81 + (i % 100) * 0.001
    const y = 36 + Math.floor(i / 100) * 0.001
    return {
      id: i + 1, image_id: i + 1,
      geom_geojson: JSON.stringify({ type: 'Polygon', coordinates: [[[x, y], [x + 0.0005, y], [x, y + 0.0005], [x, y]]] }),
    }
  })
  mockApi((url) => {
    if (url.startsWith('/footprints?')) return jsonResponse(footprints)
    if (url.startsWith('/images?')) return jsonResponse(footprints.map((f) => ({ id: f.id, filename: `frame_${f.id}.jpg` })))
    if (url === '/sessions/4') return jsonResponse({ id: 4, name: 'Roof', photo_count: count, usable_count: count })
    if (url === '/target-areas/') return jsonResponse([])
    return jsonResponse(null)
  })
}
const list = () => screen.findByRole('list', { name: 'Footprints' })
const state = () => {
  const { requestedTab, targetSessionId } = useMapStore.getState()
  return { requestedTab, targetSessionId }
}

it('selects the same footprint from the list as a click on the map', async () => {
  api(3)
  renderWithQuery(<MapTab />)
  const paths = () => document.querySelectorAll<SVGPathElement>('path.leaflet-interactive')
  await waitFor(() => expect(paths()).toHaveLength(3))
  fireEvent.click(paths()[1]!)
  const clicked = state()
  expect(clicked).toEqual({ requestedTab: 'splat', targetSessionId: 4 })
  const button = within(await list()).getByRole('button', { name: 'frame_2.jpg' })
  await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'))

  useMapStore.setState({ requestedTab: null, targetSessionId: null })
  const third = within(await list()).getByRole('button', { name: 'frame_3.jpg' })
  await userEvent.click(third)
  expect(state()).toEqual(clicked)
  expect(third.getAttribute('aria-pressed')).toBe('true')
  expect(button.getAttribute('aria-pressed')).toBe('false')
  await waitFor(() => expect(paths()[2]!.getAttribute('stroke-width')).toBe('4'))
  expect(paths()[1]!.getAttribute('stroke-width')).toBe('1.5')
})

it('draws one page of a large survey at a time', async () => {
  api(5000)
  renderWithQuery(<MapTab />)
  const rows = async () => within(await list()).getAllByRole('listitem')
  await waitFor(async () => expect(await rows()).toHaveLength(25), { timeout: 20_000 })
  expect(screen.getByText('1 to 25 of 5000')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Next footprints' }))
  expect(await rows()).toHaveLength(25)
  expect(within(await list()).getByRole('button', { name: 'frame_26.jpg' })).toBeTruthy()
}, 30_000)
