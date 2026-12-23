// level: component; area: reconstruction-splat
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import SplatViewerTab from './SplatViewerTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../../shared/stores/mapStore'

const fakeScene = { add: vi.fn(), remove: vi.fn() }
let canvas: HTMLElement
const nextClicks: { x: number; y: number; z: number }[] = []
vi.mock('./plyViewer', () => ({
  mountPlyViewer: (container: HTMLElement, _url: string, { onReady }: { onReady: (viewer: unknown) => void }) => {
    canvas = container
    queueMicrotask(() => onReady({ scene: fakeScene }))
    return () => {}
  },
}))
vi.mock('./useViewerCoords', async (importOriginal) => {
  let x = 0
  const castRay = async () => ({ worldPos: nextClicks.shift() ?? { x: ++x, y: 0, z: 0 }, screenPos: { x: 0, y: 0 } })
  return { ...(await importOriginal<typeof import('./useViewerCoords')>()), useRayCast: () => ({ castRay }) }
})

afterEach(() => { cleanup(); nextClicks.length = 0; vi.unstubAllGlobals(); vi.restoreAllMocks(); useMapStore.setState({ selectedSessionId: null, requestedTab: null }) })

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

describe('profile and volume', () => {
  // X is east, Y is down, Z is north; one scene unit is two metres.
  const GEO = {
    scale: 2, rotation: [[1, 0, 0], [0, 0, 1], [0, -1, 0]], translation: [0, 0, 0],
    utm_zone: '17N', utm_origin: [500000, 4000000],
  }
  type Heights = (points: number[][]) => Response | Promise<Response>
  // 12 m on a 4 m × 4 m block in the middle, 10 m around it.
  const block: Heights = (points) => jsonResponse({
    median_height_m: 10,
    heights_m: points.map(([x, , z]) => (Math.abs(x) < 1 && Math.abs(z) < 1 ? 12 : 10)),
  })

  async function open(heights: Heights, geo: object | null = GEO) {
    useMapStore.setState({ selectedSessionId: 4 })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ roundRect() {}, fill() {}, fillText() {} } as never)
    mockApi((url, init) => {
      if (url === '/jobs/') return jsonResponse([8, 9].map((id) => (
        { id, session_id: 4, status: 'complete', preset: 'quick', progress_pct: 100 }
      )))
      if (url === '/system/resources') return jsonResponse({ workflows: [] })
      if (url.endsWith('/geo-transform') && geo) return jsonResponse(geo)
      if (url.endsWith('/status') && !url.includes('flythrough') && !url.includes('semantic')) {
        return jsonResponse({ id: 8, status: 'complete', splat_path: 'splat.ply', frames_used: 3 })
      }
      if (url.endsWith('/surface-heights')) return heights(JSON.parse(String(init?.body)).points)
      return new Response('nope', { status: 404 })
    })
    renderWithQuery(<SplatViewerTab />)
    await userEvent.click(await screen.findByText('#8 · quick'))
  }

  async function draw(tool: RegExp, corners: [number, number][]) {
    await waitFor(() => expect((screen.getByRole('button', { name: tool }) as HTMLButtonElement).disabled).toBe(false))
    await userEvent.click(screen.getByRole('button', { name: tool }))
    await waitFor(() => expect(canvas.style.cursor).toBe('crosshair'))
    nextClicks.push(...corners.map(([x, z]) => ({ x, y: -5, z })))
    for (let i = corners.length; i > 0; i--) fireEvent.click(canvas)
    await waitFor(() => expect(nextClicks).toHaveLength(0))
    await screen.findByRole('button', { name: /Clear/ })
    fireEvent.doubleClick(canvas)
  }
  const SQUARE: [number, number][] = [[-2, -2], [2, -2], [2, 2], [-2, 2]]

  it('computes a volume from the heights the server sampled', async () => {
    await open(block)
    await draw(/Volume/, SQUARE)
    expect(await screen.findByText('Net Cut')).toBeTruthy()
    // 4 m × 4 m × 2 m above a 10 m base.
    expect(screen.getAllByText('32.00').length).toBeGreaterThan(0)
    expect(screen.getByText(/level plane at 10\.00 m/)).toBeTruthy()
  })

  it('draws a profile from the heights the server sampled', async () => {
    await open(block)
    await draw(/Profile/, [[-2, 0], [2, 0]])
    expect(await screen.findByText('Elevation Profile')).toBeTruthy()
    expect(screen.getByText('12.0')).toBeTruthy()
    expect(screen.getByText(/8\.0 m$/)).toBeTruthy()
  })

  it('shows why a measurement failed and gives no number', async () => {
    await open((points) => points.length ? jsonResponse({ detail: 'Failed to read the splat' }, 422) : block(points))
    await draw(/Volume/, SQUARE)
    expect((await screen.findByRole('alert')).textContent).toBe('Failed to read the splat')
    expect(screen.queryByText('Cut / Fill Volume')).toBeNull()
  })

  it('takes no clicks while the surface cannot be read', async () => {
    await open(() => jsonResponse({ detail: 'The splat has no solid Gaussians' }, 422))
    await waitFor(() => expect((screen.getByRole('button', { name: /Volume/ }) as HTMLButtonElement).disabled).toBe(false))
    await userEvent.click(screen.getByRole('button', { name: /Volume/ }))
    expect((await screen.findByRole('alert')).textContent).toBe('The splat has no solid Gaussians')
    expect(canvas.style.cursor).toBe('')
  })

  it.each([
    ['the drawing is cleared', /Clear/],
    ['another tool is started', /Area/],
    ['another reconstruction is opened', /#9/],
  ])('drops heights that arrive after %s', async (_case, button) => {
    let answer = () => {}
    await open((points) => points.length
      ? new Promise((resolve) => { answer = () => resolve(block(points) as Response) })
      : block(points))
    await draw(/Volume/, SQUARE)
    expect(await screen.findByText('Reading surface heights…')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: button }))
    answer()
    await waitFor(() => expect(screen.queryByText('Reading surface heights…')).toBeNull())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByText('Cut / Fill Volume')).toBeNull()
  })

  it('stays off without a geo-transform', async () => {
    await open(block, null)
    expect(await screen.findByText(/not georeferenced/)).toBeTruthy()
    expect((screen.getByRole('button', { name: /Profile/ }) as HTMLButtonElement).disabled).toBe(true)
  })
})
