// level: component; area: reconstruction-splat
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import SplatViewerTab from './SplatViewerTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../../shared/stores/mapStore'

const fakeScene = { add: vi.fn(), remove: vi.fn() }
let canvas: HTMLElement
vi.mock('./plyViewer', () => ({
  mountPlyViewer: (container: HTMLElement, _url: string, { onReady }: { onReady: (viewer: unknown) => void }) => {
    canvas = container
    queueMicrotask(() => onReady({ scene: fakeScene }))
    return () => {}
  },
}))
vi.mock('./useViewerCoords', async (importOriginal) => {
  let x = 0
  const castRay = async () => ({ worldPos: { x: ++x, y: 0, z: 0 }, screenPos: { x: 0, y: 0 } })
  return { ...(await importOriginal<typeof import('./useViewerCoords')>()), useRayCast: () => ({ castRay }) }
})

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); useMapStore.setState({ selectedSessionId: null, requestedTab: null }) })

it('guides an operator with no selected session to Overview', async () => {
  mockApi(() => jsonResponse({ workflows: [] }))
  renderWithQuery(<SplatViewerTab />)
  expect(screen.getByRole('heading', { name: 'No session selected' })).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Open Overview' }))
  expect(useMapStore.getState().requestedTab).toBe('overview')
})

it('loads jobs for the session and explains when no reconstruction exists', async () => {
  useMapStore.setState({ selectedSessionId: 4 })
  const fetchMock = mockApi((url) => {
    if (url === '/jobs/') return jsonResponse([])
    if (url === '/system/resources') return jsonResponse({ workflows: [] })
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<SplatViewerTab />)
  expect(await screen.findByText('No reconstructions for this session. Start one in the Reconstruct tab.')).toBeTruthy()
  expect(fetchMock.mock.calls.some(([url]) => url === '/jobs/')).toBe(true)
})

it('renders current-session training progress and waits for a completed reconstruction', async () => {
  useMapStore.setState({ selectedSessionId: 4 })
  mockApi((url) => {
    if (url === '/jobs/') return jsonResponse([
      { id: 8, session_id: 4, status: 'running_gsplat', preset: 'quick', progress_pct: 45, step: 'Training' },
      { id: 9, session_id: 5, status: 'complete', preset: 'full', progress_pct: 100 },
    ])
    if (url === '/system/resources') return jsonResponse({ workflows: [] })
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<SplatViewerTab />)
  expect(await screen.findByText('#8 · quick')).toBeTruthy()
  expect(screen.getByText('45%')).toBeTruthy()
  expect(screen.getByText('Reconstruction in progress…')).toBeTruthy()
  expect(screen.queryByText('#9 · full')).toBeNull()
})

it('keeps both points when two measure clicks resolve before a re-render', async () => {
  useMapStore.setState({ selectedSessionId: 4 })
  // jsdom has no 2d canvas; the distance label only needs the calls to succeed.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ roundRect() {}, fill() {}, fillText() {} } as never)
  mockApi((url) => {
    if (url === '/jobs/') return jsonResponse([
      { id: 8, session_id: 4, status: 'complete', preset: 'quick', progress_pct: 100 },
    ])
    if (url === '/system/resources') return jsonResponse({ workflows: [] })
    return new Response('nope', { status: 404 })
  })
  renderWithQuery(<SplatViewerTab />)
  await userEvent.click(await screen.findByText('#8 · quick'))
  await userEvent.click(await screen.findByRole('button', { name: /distance/i }))
  await waitFor(() => expect(canvas.style.cursor).toBe('crosshair'))

  fireEvent.click(canvas)
  fireEvent.click(canvas)

  await waitFor(() => expect(fakeScene.add).toHaveBeenCalled())
  const line = fakeScene.add.mock.calls.at(-1)![0].children[0]
  expect(line.geometry.attributes.position.count).toBe(2)
})
