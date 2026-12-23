// level: component; area: reconstruction-splat
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Scene } from 'three'
import type { Line, Mesh, Points } from 'three'
import type { PlyViewer } from './plyViewer'
import SplatViewerTab from './SplatViewerTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { worldToGps } from './useViewerCoords'
import type { GroundPlane } from './useViewerCoords'
import type { GeoTransform } from '../../types/api'
import { useMapStore } from '../../shared/stores/mapStore'

// Member names are checked against the real library in plyViewer.test.ts; typing the fake
// as PlyViewer keeps it to those.
const viewer = {
  threeScene: new Scene(),
  transitioningCameraTarget: false,
  forceRenderNextFrame: vi.fn(),
} as unknown as PlyViewer
const drawn = () => viewer.threeScene.children.flatMap((group) => group.children)
let canvas: HTMLElement
type Point = { x: number; y: number; z: number }
const nextClicks: Point[] = []
let castDelay = 0
const clickPlanes: GroundPlane[] = []
vi.mock('./plyViewer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./plyViewer')>()),
  mountPlyViewer: (container: HTMLElement, _url: string, { onReady }: { onReady: (viewer: PlyViewer) => void }) => {
    canvas = container
    queueMicrotask(() => onReady(viewer))
    return () => {}
  },
}))
vi.mock('./useViewerCoords', async (importOriginal) => {
  let x = 0
  const castRay = async () => {
    const worldPos = nextClicks.shift() ?? { x: ++x, y: 0, z: 0 }
    if (castDelay) await new Promise((resolve) => setTimeout(resolve, castDelay))
    return { worldPos, screenPos: { x: 0, y: 0 } }
  }
  return { ...(await importOriginal<typeof import('./useViewerCoords')>()), useRayCast: (_viewer: unknown, _container: unknown, plane: GroundPlane) => { clickPlanes.push(plane); return { castRay } } }
})

afterEach(() => { cleanup(); nextClicks.length = 0; castDelay = 0; viewer.threeScene.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); useMapStore.setState({ selectedSessionId: null, requestedTab: null }) })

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

  await waitFor(() => expect(drawn().find((o) => o.type === 'Line')).toBeTruthy())
  const line = drawn().find((o) => o.type === 'Line') as Line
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

  async function open(heights: Heights, geo: object | null = GEO, extra: Record<string, unknown> = {}) {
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
      const more = Object.entries(extra).find(([path]) => url.endsWith(path))
      if (more) return jsonResponse(more[1])
      if (url.endsWith('/surface-heights')) return heights(JSON.parse(String(init?.body)).points)
      return new Response('nope', { status: 404 })
    })
    renderWithQuery(<SplatViewerTab />)
    await userEvent.click(await screen.findByText('#8 · quick'))
  }

  async function start(tool: RegExp) {
    await waitFor(() => expect((screen.getByRole('button', { name: tool }) as HTMLButtonElement).disabled).toBe(false))
    await userEvent.click(screen.getByRole('button', { name: tool }))
    await waitFor(() => expect(canvas.style.cursor).toBe('crosshair'))
  }

  async function draw(tool: RegExp, corners: [number, number][]) {
    await start(tool)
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

  it('puts the click plane at the surface height for every tool', async () => {
    await open(block)
    for (const tool of [/Annotate/, /Distance/, /Area/, /Profile/, /Volume/]) {
      await start(tool)
      // 10 m at 2 m per scene unit.
      expect(clickPlanes.at(-1)).toEqual({ normal: [0, -1, 0], constant: -5 })
    }
  })

  it('says so when distance and area cannot use the surface height', async () => {
    await open(() => jsonResponse({ detail: 'The splat has no solid Gaussians' }, 422))
    await start(/Area/)
    expect((await screen.findByRole('alert')).textContent).toMatch(/height 0 m instead of on the ground/)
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

  it('counts the last corner when the double-click comes before its ray cast is done', async () => {
    await open(block)
    castDelay = 30
    await start(/Volume/)
    nextClicks.push(...SQUARE.map(([x, z]) => ({ x, y: -5, z })))
    for (let i = 0; i < 4; i++) fireEvent.click(canvas, { detail: 1 })
    fireEvent.click(canvas, { detail: 2 })
    fireEvent.doubleClick(canvas)
    expect(await screen.findByText('Net Cut')).toBeTruthy()
    expect(screen.getAllByText('32.00').length).toBeGreaterThan(0)
  })

  it('stores a double-clicked corner once', async () => {
    await open(block)
    await start(/Area/)
    nextClicks.push({ x: 1, y: 0, z: 0 }, { x: 5, y: 0, z: 0 })
    for (const detail of [1, 1, 2]) fireEvent.click(canvas, { detail })
    fireEvent.doubleClick(canvas)
    await waitFor(() => expect(drawn().find((o) => o.type === 'Line')).toBeTruthy())
    const dots = drawn().find((o) => o.type === 'Points') as Points
    expect(dots.geometry.attributes.position.count).toBe(2)
  })

  it('shows the first corner as a dot, and removes it on clear', async () => {
    await open(block)
    await start(/Profile/)
    fireEvent.click(canvas)
    await waitFor(() => expect(drawn().map((o) => o.type)).toEqual(['Points']))
    await userEvent.click(screen.getByRole('button', { name: /Clear/ }))
    await waitFor(() => expect(drawn()).toEqual([]))
  })

  it('ignores the click that ends a drag but not one with a little jitter', async () => {
    await open(block)
    await start(/Profile/)
    const press = (dx: number) => {
      fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10 })
      fireEvent.pointerMove(canvas, { clientX: 10 + dx, clientY: 10 })
      // Back where it started: only the path shows that this was a drag.
      fireEvent.pointerMove(canvas, { clientX: 10, clientY: 10 })
      fireEvent.pointerUp(canvas, { clientX: 10, clientY: 10 })
      fireEvent.click(canvas, { clientX: 10, clientY: 10 })
    }
    press(60)
    press(2)
    await waitFor(() => expect(drawn().length).toBeGreaterThan(0))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((drawn()[0] as Points).geometry.attributes.position.count).toBe(1)
  })

  it('holds the camera still while a tool is active and only then', async () => {
    await open(block)
    expect(Object.hasOwn(viewer, 'onMouseClick')).toBe(false)
    viewer.transitioningCameraTarget = true
    for (const tool of [/Annotate/, /Distance/, /Area/, /Profile/, /Volume/]) {
      await start(tool)
      expect(Object.hasOwn(viewer, 'onMouseClick')).toBe(true)
      expect(viewer.transitioningCameraTarget).toBe(false)
    }
    await userEvent.click(screen.getByRole('button', { name: /Volume/ }))
    expect(Object.hasOwn(viewer, 'onMouseClick')).toBe(false)
  })

  it('draws gaps around their cell centre and annotations at their GPS position', async () => {
    // 60° tilt, so a swapped or untilted axis cannot pass.
    const [c, s] = [0.5, Math.sqrt(3) / 2]
    const tilted: GeoTransform = {
      ...GEO, rotation: [[1, 0, 0], [0, c, -s], [0, s, c]], translation: [1, 2, 3], utm_origin: [500000, 4000000],
    }
    const at = { x: 3, y: -2, z: 4 }
    const gps = worldToGps(at, tilted)!
    await open(block, tilted, {
      '/coverage-gaps': [{ x: 1, y: 2, z: 3, size: 0.5, level: 'thin' }],
      '/annotations': [{ id: 1, label: 'Tank', color: '#ff0000', lat: gps.lat, lon: gps.lon, alt_m: gps.alt }],
    })
    const sprite = await waitFor(() => {
      const found = drawn().find((o) => o.type === 'Sprite')
      expect(found).toBeTruthy()
      return found!
    })
    for (const axis of ['x', 'y', 'z'] as const) expect(sprite.position[axis]).toBeCloseTo(at[axis], 4)

    await userEvent.click(await screen.findByRole('button', { name: /Coverage Gaps/ }))
    const box = await waitFor(() => {
      const found = drawn().find((o) => o.type === 'Mesh') as Mesh | undefined
      expect(found).toBeTruthy()
      return found!
    })
    expect(box.position.toArray()).toEqual([1.25, 2.25, 3.25])
    const dispose = vi.spyOn(box.geometry, 'dispose')
    await userEvent.click(screen.getByRole('button', { name: /Coverage Gaps/ }))
    await waitFor(() => expect(dispose).toHaveBeenCalled())
    expect(drawn().map((o) => o.type)).toEqual(['Sprite'])
  })
})
