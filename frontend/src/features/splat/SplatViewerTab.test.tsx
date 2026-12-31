// level: component; area: reconstruction-splat
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { defaultScheduler, focusManager, notifyManager } from '@tanstack/react-query'
import userEvent from '@testing-library/user-event'
import { Scene } from 'three'
import { Color, Matrix4 } from 'three'
import type { InstancedMesh, MeshBasicMaterial, Points } from 'three'
import type { SplatViewerHandle } from './plyViewer'
import SplatViewerTab from './SplatViewerTab'
import { asksForRuns, jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { fakePen } from '../../test/splatLibrary'
import { worldToGps } from './useViewerCoords'
import type { LocatePoint } from './useViewerCoords'
import type { GeoTransform } from '../../types/api'
import { useMapStore } from '../../shared/stores/mapStore'

// Member names are checked against the real library in plyViewer.test.ts; typing the fake
// as SplatViewerHandle keeps it to those.
const viewer = {
  threeScene: new Scene(),
  transitioningCameraTarget: false,
  forceRenderNextFrame: vi.fn(),
} as unknown as SplatViewerHandle
const drawn = () => viewer.threeScene.children.flatMap((group) => group.children)
/** How many corners the drawing has. */
const dots = () => (drawn().find((o) => o.type === 'Points') as Points | undefined)?.geometry.attributes.position!.count ?? 0
const clear = () => screen.getAllByRole('button', { name: 'Clear' })[0] as HTMLButtonElement
const shownRun = (name: string) => screen.findByRole('button', { name })
let canvas: HTMLElement
type Point = { x: number; y: number; z: number }
const nextClicks: Point[] = []
let castDelay = 0
let locateClick: LocatePoint | null = null
// While set, each cast waits here to be answered by the test.
let heldCasts: ((answer: Point | Error) => void)[] | null = null
vi.mock('./plyViewer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./plyViewer')>()),
  mountPlyViewer: (container: HTMLElement, _url: string, { onReady }: { onReady: (viewer: SplatViewerHandle) => void }) => {
    canvas = container
    queueMicrotask(() => onReady(viewer))
    return () => {}
  },
}))
vi.mock('./useViewerCoords', async (importOriginal) => {
  let x = 0
  const castRay = async () => {
    if (heldCasts) {
      const held = heldCasts
      const answer = await new Promise<Point | Error>((resolve) => { held.push(resolve) })
      if (answer instanceof Error) throw answer
      return { worldPos: answer, screenPos: { x: 0, y: 0 } }
    }
    const worldPos = nextClicks.shift() ?? { x: ++x, y: 0, z: 0 }
    if (castDelay) await new Promise((resolve) => setTimeout(resolve, castDelay))
    return { worldPos, screenPos: { x: 0, y: 0 } }
  }
  return { ...(await importOriginal<typeof import('./useViewerCoords')>()), useRayCast: (_viewer: unknown, _container: unknown, locate: LocatePoint | null) => { locateClick = locate; return { castRay } } }
})

afterEach(() => { cleanup(); nextClicks.length = 0; castDelay = 0; heldCasts = null; viewer.threeScene.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); useMapStore.setState({ selectedSessionId: null, requestedTab: null }) })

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
    if (asksForRuns(url)) return jsonResponse([])
    if (url === '/system/resources') return jsonResponse({ workflows: [] })
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<SplatViewerTab />)
  expect(await screen.findByText('No run of this session has made one. Start a run in Reconstruct.')).toBeTruthy()
  expect(fetchMock.mock.calls.some(([url]) => asksForRuns(url))).toBe(true)
})

it('renders current-session training progress and waits for a completed reconstruction', async () => {
  useMapStore.setState({ selectedSessionId: 4 })
  mockApi((url) => {
    if (url === '/jobs/?session_id=4&limit=200') return jsonResponse([
      { id: 8, session_id: 4, status: 'running_gsplat', preset: 'quick', progress_pct: 45, step: 'Training', frames_used: 3 },
    ])
    if (url === '/system/resources') return jsonResponse({ workflows: [] })
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<SplatViewerTab />)
  await userEvent.click(await shownRun('1 run in progress'))
  expect(screen.getByText('Run 8, quick')).toBeTruthy()
  expect(screen.getByText('45%')).toBeTruthy()
  expect(screen.getByText('Reconstruction in progress…')).toBeTruthy()
})

it('keeps both points when two measure clicks resolve before a re-render', async () => {
  useMapStore.setState({ selectedSessionId: 4 })
  fakePen()
  mockApi((url) => {
    if (asksForRuns(url)) return jsonResponse([
      { id: 8, session_id: 4, status: 'complete', preset: 'quick', progress_pct: 100, frames_used: 3 },
    ])
    if (url === '/system/resources') return jsonResponse({ workflows: [] })
    if (url.endsWith('/geo-transform')) {
      return jsonResponse({ scale: 1, rotation: [[1, 0, 0], [0, 0, 1], [0, -1, 0]], translation: [0, 0, 0], utm_zone: '17N', utm_origin: [500000, 4000000] })
    }
    return new Response('nope', { status: 404 })
  })
  renderWithQuery(<SplatViewerTab />)
  await shownRun('Run 8, quick')
  await waitFor(() => expect((screen.getByRole('button', { name: /distance/i }) as HTMLButtonElement).disabled).toBe(false))
  await userEvent.click(screen.getByRole('button', { name: /distance/i }))
  await waitFor(() => expect(canvas.style.cursor).toBe('crosshair'))

  fireEvent.click(canvas)
  fireEvent.click(canvas)

  await waitFor(() => expect(dots()).toBe(2))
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
    heights_m: points.map(([x, , z]) => (Math.abs(x!) < 1 && Math.abs(z!) < 1 ? 12 : 10)),
  })

  async function open(heights: Heights, geo: object | null = GEO, extra: Record<string, unknown> = {}, workflows: object[] = []) {
    useMapStore.setState({ selectedSessionId: 4 })
    const { fillText } = fakePen()
    mockApi((url, init) => {
      if (asksForRuns(url)) return jsonResponse([8, 9].map((id) => (
        { id, session_id: 4, status: 'complete', preset: 'quick', progress_pct: 100, frames_used: 3 }
      )))
      if (url === '/system/resources') return jsonResponse({ workflows })
      if (url.endsWith('/geo-transform') && geo) return jsonResponse(geo)
      if (url.endsWith('/status') && !url.includes('flythrough') && !url.includes('semantic')) {
        return jsonResponse({ id: 8, status: 'complete', splat_path: 'splat.ply', frames_used: 3 })
      }
      const more = Object.entries(extra).find(([path]) => url.endsWith(path))
      if (more) return jsonResponse(more[1])
      if (/\/(annotations|measurements)$/.test(url)) return jsonResponse([])
      if (url.endsWith('/semantic-labels/status')) return jsonResponse({ id: 8, semantic_status: null })
      if (url.endsWith('/surface-point')) return jsonResponse({ point: [0, -6, 0] })
      if (url.endsWith('/surface-heights')) return heights(JSON.parse(String(init?.body)).points)
      return new Response('nope', { status: 404 })
    })
    const view = renderWithQuery(<SplatViewerTab />)
    await shownRun('Run 8, quick')
    return { ...view, fillText }
  }
  async function openRun9() {
    await userEvent.click(screen.getByRole('button', { name: 'Run 8, quick' }))
    await userEvent.click(screen.getByRole('button', { name: /^Run 9, quick/ }))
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
    await waitFor(() => expect(dots()).toBe(corners.length))
    fireEvent.doubleClick(canvas)
  }
  const SQUARE: [number, number][] = [[-2, -2], [2, -2], [2, 2], [-2, 2]]

  it('computes a volume from the heights the server sampled', async () => {
    await open(block)
    await draw(/Volume/, SQUARE)
    expect(await screen.findByText('Net cut')).toBeTruthy()
    // 4 m × 4 m × 2 m above a 10 m base.
    expect(screen.getAllByText('32.00').length).toBeGreaterThan(0)
    expect(screen.getByText(/level plane at 10\.00 m/)).toBeTruthy()
  })

  it('draws a profile from the heights the server sampled', async () => {
    await open(block)
    await draw(/Profile/, [[-2, 0], [2, 0]])
    expect(await screen.findByText('12.0')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Elevation profile' })).toBeTruthy()
    expect(screen.getByText(/8\.0 m$/)).toBeTruthy()
  })

  it('shows why a measurement failed and gives no number', async () => {
    await open((points) => points.length ? jsonResponse({ detail: 'Failed to read the splat' }, 422) : block(points))
    await draw(/Volume/, SQUARE)
    expect((await screen.findByRole('alert')).textContent).toBe('Failed to read the splat')
    expect(screen.queryByText('Net cut')).toBeNull()
  })

  it('puts clicks on the surface for every tool', async () => {
    await open(block)
    const ray = { origin: { x: 0, y: -20, z: 0 }, direction: { x: 0, y: 1, z: 0 } }
    for (const tool of [/Annotate/, /Distance/, /Area/, /Profile/, /Volume/]) {
      await start(tool)
      expect(await locateClick!(ray)).toEqual({ x: 0, y: -6, z: 0 })
    }
  })

  it('saves no annotation at a made-up height when the surface cannot be read', async () => {
    await open(() => jsonResponse({ detail: 'The splat has no solid Gaussians' }, 422))
    await waitFor(() => expect((screen.getByRole('button', { name: /Annotate/ }) as HTMLButtonElement).disabled).toBe(false))
    await userEvent.click(screen.getByRole('button', { name: /Annotate/ }))
    expect((await screen.findByRole('alert')).textContent).toBe('The splat has no solid Gaussians')
    expect(canvas.style.cursor).toBe('')
    expect(locateClick).toBeNull()
  })

  it('stores an annotation at the height of the clicked surface', async () => {
    await open(block)
    await start(/Annotate/)
    nextClicks.push({ x: 0.5, y: -6, z: 0.5 })
    fireEvent.click(canvas)
    await userEvent.type(await screen.findByPlaceholderText('Label…'), 'Roof')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      const sent = vi.mocked(fetch).mock.calls.find(([url, init]) => (
        String(url).endsWith('/annotations') && init?.method === 'POST'
      ))
      expect(JSON.parse(String(sent?.[1]?.body)).alt_m).toBeCloseTo(12, 9)
    })
  })

  const settled = () => new Promise((resolve) => setTimeout(resolve, 20))
  const corners = () => {
    const placed = drawn().find((o) => o.type === 'Points') as Points | undefined
    return placed ? Array.from(placed.geometry.attributes.position!.array) : []
  }
  const at = (x: number) => ({ x, y: -5, z: 0 })

  it('keeps click order when a later click is placed first, and shows what is pending', async () => {
    await open(block)
    await start(/Area/)
    heldCasts = []
    fireEvent.click(canvas)
    expect(screen.getByText('Placing the point…')).toBeTruthy()
    fireEvent.click(canvas)
    expect(screen.getByText('Placing 2 points…')).toBeTruthy()
    heldCasts[1]!(at(2))
    await settled()
    expect(corners()).toEqual([])
    heldCasts[0]!(at(1))
    await waitFor(() => expect(corners()).toEqual([1, -5, 0, 2, -5, 0]))
    expect(screen.getByText('Point placed at a height of 10.0 m.')).toBeTruthy()
  })

  it('drops the clicks after one that failed, and does not close the outline', async () => {
    await open(block)
    await start(/Volume/)
    heldCasts = []
    for (let i = 0; i < 4; i++) fireEvent.click(canvas, { detail: 1 })
    fireEvent.doubleClick(canvas)
    heldCasts[0]!(at(1))
    heldCasts[1]!(new Error('No point placed: nothing there.'))
    heldCasts[2]!(at(3))
    heldCasts[3]!(at(4))
    expect((await screen.findByRole('alert')).textContent)
      .toBe('No point placed: nothing there. The clicks after it were dropped too.')
    await settled()
    expect(corners()).toEqual([1, -5, 0])
    expect(canvas.style.cursor).toBe('crosshair')

    // A double-click whose own corner failed must not close either.
    fireEvent.click(canvas, { detail: 1 })
    heldCasts[4]!(new Error('No point placed: nothing there.'))
    expect(await screen.findByText('No point placed: nothing there.')).toBeTruthy()
    fireEvent.click(canvas, { detail: 2 })
    fireEvent.doubleClick(canvas)
    await settled()
    expect(canvas.style.cursor).toBe('crosshair')

    fireEvent.click(canvas, { detail: 1 })
    expect(screen.queryByRole('alert')).toBeNull()
    heldCasts[5]!(at(6))
    await waitFor(() => expect(corners()).toEqual([1, -5, 0, 6, -5, 0]))
  })

  it.each([
    ['the drawing is cleared', () => userEvent.click(clear())],
    ['another tool is started', () => userEvent.click(screen.getByRole('button', { name: 'Distance' }))],
    ['another reconstruction is opened', openRun9],
  ])('drops a point that is placed after %s', async (_case, act) => {
    await open(block)
    await start(/Area/)
    fireEvent.click(canvas)
    await waitFor(() => expect(clear().disabled).toBe(false))
    heldCasts = []
    fireEvent.click(canvas)
    await act()
    await waitFor(() => expect(corners()).toEqual([]))
    heldCasts[0]!(at(7))
    await settled()
    expect(corners()).toEqual([])
    await waitFor(() => expect(clear().disabled).toBe(true))
    expect(screen.queryByText(/Placing/)).toBeNull()
  })

  it('labels distance as horizontal and slope, and area as horizontal', async () => {
    const { fillText } = await open(block)
    await start(/Distance/)
    // 30 m apart on the ground and 40 m in height.
    nextClicks.push({ x: 0, y: 0, z: 0 }, { x: 15, y: -20, z: 0 })
    fireEvent.click(canvas)
    fireEvent.click(canvas)
    await waitFor(() => expect(fillText).toHaveBeenCalled())
    const [, horizontal, slope] = /^([\d.]+) m horizontal, ([\d.]+) m slope$/.exec(fillText.mock.lastCall![0])!
    expect(Number(horizontal)).toBeCloseTo(30, 0)
    expect(Number(slope)).toBeCloseTo(50, 0)

    fillText.mockClear()
    await start(/Area/)
    // A 20 m × 20 m square on the ground whose corners differ in height.
    nextClicks.push({ x: 0, y: 0, z: 0 }, { x: 10, y: -9, z: 0 }, { x: 10, y: 0, z: 10 }, { x: 0, y: -4, z: 10 })
    for (let i = 0; i < 4; i++) fireEvent.click(canvas)
    await waitFor(() => expect(fillText.mock.lastCall?.[0]).toMatch(/^(39[89]|40[0-2]) m² horizontal$/))
  })

  it('says so when distance and area cannot use the surface height', async () => {
    await open(() => jsonResponse({ detail: 'The splat has no solid Gaussians' }, 422))
    await start(/Area/)
    expect((await screen.findByRole('alert')).textContent).toMatch(/height 0 m instead of on the ground/)
  })

  it.each([
    ['the surface never loads', false],
    ['the surface loads halfway through', true],
  ])('offers no save for a distance with a point on the flat plane: %s', async (_case, recovers) => {
    let failing = true
    await open((points) => failing
      ? jsonResponse({ detail: 'The splat has no solid Gaussians' }, 422)
      : block(points))
    await start(/Distance/)
    await screen.findByRole('alert')
    heldCasts = []
    // Answer each click with whatever places points at that moment.
    const click = async (x: number) => {
      const before = heldCasts!.length
      fireEvent.click(canvas)
      await waitFor(() => expect(heldCasts).toHaveLength(before + 1))
      const point = await locateClick!({ origin: { x, y: -3, z: 0 }, direction: { x: 0, y: 1, z: 0 } })
      await act(async () => heldCasts![before]!(point))
    }
    await click(3)
    if (recovers) {
      failing = false
      act(() => { focusManager.setFocused(false); focusManager.setFocused(true) })
      expect(await screen.findByText(/Clicks land on the reconstructed surface/)).toBeTruthy()
    }
    await click(5)
    expect(await screen.findByText(/cannot be saved: a point is on the flat plane/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    focusManager.setFocused(undefined)
  })

  it('takes no clicks while the surface cannot be read', async () => {
    await open(() => jsonResponse({ detail: 'The splat has no solid Gaussians' }, 422))
    await waitFor(() => expect((screen.getByRole('button', { name: /Volume/ }) as HTMLButtonElement).disabled).toBe(false))
    await userEvent.click(screen.getByRole('button', { name: /Volume/ }))
    expect((await screen.findByRole('alert')).textContent).toBe('The splat has no solid Gaussians')
    expect(canvas.style.cursor).toBe('')
  })

  it.each([
    ['the drawing is cleared', () => userEvent.click(clear())],
    ['another tool is started', () => userEvent.click(screen.getByRole('button', { name: 'Area' }))],
    ['another reconstruction is opened', openRun9],
  ])('drops heights that arrive after %s', async (_case, act) => {
    let answer = () => {}
    await open((points) => points.length
      ? new Promise((resolve) => { answer = () => resolve(block(points) as Response) })
      : block(points))
    await draw(/Volume/, SQUARE)
    expect(await screen.findByText('Reading surface heights…')).toBeTruthy()
    await act()
    answer()
    await waitFor(() => expect(screen.queryByText('Reading surface heights…')).toBeNull())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByText('Net cut')).toBeNull()
  })

  it('gives the terms of the semantic model before it can be downloaded', async () => {
    await open(block, GEO, {}, [{ key: 'semantic_labeling', label: 'Semantic labeling', available: true, missing: [] }])
    await userEvent.click(await screen.findByRole('button', { name: 'Semantic labels' }))
    expect(await screen.findByRole('button', { name: 'Compute labels' })).toBeTruthy()
    expect(screen.getByText(/for research or evaluation only/)).toBeTruthy()
  })

  it('offers no measuring tool without a geo-transform', async () => {
    await open(block, null)
    expect(await screen.findByText(/no proven scale or location, so measuring is off/)).toBeTruthy()
    for (const tool of [/Distance/, /Area/, /Profile/, /Volume/]) {
      expect((screen.getByRole('button', { name: tool }) as HTMLButtonElement).disabled).toBe(true)
    }
  })

  it('counts the last corner when the double-click comes before its ray cast is done', async () => {
    await open(block)
    castDelay = 30
    await start(/Volume/)
    nextClicks.push(...SQUARE.map(([x, z]) => ({ x, y: -5, z })))
    for (let i = 0; i < 4; i++) fireEvent.click(canvas, { detail: 1 })
    fireEvent.click(canvas, { detail: 2 })
    fireEvent.doubleClick(canvas)
    expect(await screen.findByText('Net cut')).toBeTruthy()
    expect(screen.getAllByText('32.00').length).toBeGreaterThan(0)
  })

  it('stores a double-clicked corner once', async () => {
    await open(block)
    await start(/Area/)
    nextClicks.push({ x: 1, y: 0, z: 0 }, { x: 5, y: 0, z: 0 })
    for (const detail of [1, 1, 2]) fireEvent.click(canvas, { detail })
    fireEvent.doubleClick(canvas)
    await waitFor(() => expect(dots()).toBe(2))
    await settled()
    expect(dots()).toBe(2)
  })

  it('shows the first corner as a dot, and removes it on clear', async () => {
    await open(block)
    await start(/Profile/)
    fireEvent.click(canvas)
    await waitFor(() => expect(drawn().map((o) => o.type)).toEqual(['Points']))
    await userEvent.click(clear())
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
    expect((drawn()[0] as Points).geometry.attributes.position!.count).toBe(1)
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
      '/coverage-gaps': [
        { x: 1, y: 2, z: 3, size: 0.5, level: 'thin' },
        { x: -4, y: 0, z: 1, size: 2, level: 'very_sparse' },
        { x: 6, y: 7, z: 8, size: 1, level: 'thin' },
        { x: 0, y: 0, z: 0, size: 1, level: 'new-level' },
      ],
      '/annotations': [{ id: 1, label: 'Tank', color: '#ff0000', lat: gps.lat, lon: gps.lon, alt_m: gps.alt }],
    })
    const sprite = await waitFor(() => {
      const found = drawn().find((o) => o.type === 'Sprite')
      expect(found).toBeTruthy()
      return found!
    })
    for (const axis of ['x', 'y', 'z'] as const) expect(sprite.position[axis]).toBeCloseTo(at[axis], 4)

    await userEvent.click(await screen.findByRole('button', { name: /Coverage gaps/ }))
    const boxes = await waitFor(() => {
      const found = gapMeshes()
      expect(found).toHaveLength(3)
      return found
    })
    expect(boxes.map(describeCells)).toEqual([
      { color: 0xf97316, opacity: 0.35, cells: [[1.25, 2.25, 3.25, 0.5], [6.5, 7.5, 8.5, 1]] },
      { color: 0xef4444, opacity: 0.4, cells: [[-3, 1, 2, 2]] },
      { color: 0xffffff, opacity: 0.35, cells: [[0.5, 0.5, 0.5, 1]] },
    ])
    const dispose = vi.spyOn(boxes[0]!.geometry, 'dispose')
    const released = vi.fn()
    for (const box of boxes) box.addEventListener('dispose', released)
    await userEvent.click(screen.getByRole('button', { name: /Coverage gaps/ }))
    await waitFor(() => expect(dispose).toHaveBeenCalled())
    expect(released).toHaveBeenCalledTimes(3)
    expect(drawn().map((o) => o.type)).toEqual(['Sprite'])
  })

  const gapMeshes = () => drawn().filter((o) => (o as InstancedMesh).isInstancedMesh) as InstancedMesh[]
  function describeCells(mesh: InstancedMesh) {
    const { color, opacity } = mesh.material as MeshBasicMaterial
    const cells = Array.from({ length: mesh.count }, (_, i) => {
      const m = new Matrix4()
      mesh.getMatrixAt(i, m)
      return [m.elements[12], m.elements[13], m.elements[14], m.elements[0]]
    })
    return { color: new Color(color).getHex(), opacity, cells }
  }
  const cell = (x: number, level = 'thin') => ({ x, y: 0, z: 0, size: 1, level })

  it('draws one object per gap level however many cells there are', async () => {
    const levels = ['sparse', 'thin', 'very_sparse']
    await open(block, GEO, {
      '/coverage-gaps': Array.from({ length: 900 }, (_, i) => cell(i, levels[i % 3])),
    })
    await userEvent.click(await screen.findByRole('button', { name: /Coverage gaps/ }))
    await waitFor(() => expect(gapMeshes().map((mesh) => mesh.count)).toEqual([300, 300, 300]))
  })

  /** The gaps have been shown once and are hidden again. */
  async function knownGaps() {
    const toggle = await screen.findByRole('button', { name: /Coverage gaps/ })
    fireEvent.click(toggle)
    await waitFor(() => expect(gapMeshes()).toHaveLength(1))
    fireEvent.click(toggle)
    await waitFor(() => expect(gapMeshes()).toHaveLength(0))
    return toggle
  }

  // three is imported on demand; each case acts before that import has resolved.
  it('draws nothing when gaps are hidden while three is loading', async () => {
    await open(block, GEO, { '/coverage-gaps': [cell(1)] })
    const toggle = await knownGaps()
    const add = vi.spyOn(viewer.threeScene, 'add')
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    await settled()
    expect(add).not.toHaveBeenCalled()
  })

  it('draws only the new cells when gaps are refreshed while three is loading', async () => {
    const { client } = await open(block, GEO, { '/coverage-gaps': [cell(1)] })
    const toggle = await knownGaps()
    const add = vi.spyOn(viewer.threeScene, 'add')
    fireEvent.click(toggle)
    // Query results are normally announced a timer later, after the import.
    notifyManager.setScheduler((announce) => announce())
    act(() => { client.setQueryData(['coverage-gaps', 8], [cell(5), cell(6)]) })
    notifyManager.setScheduler(defaultScheduler)
    await waitFor(() => expect(gapMeshes()).toHaveLength(1))
    await settled()
    expect(add).toHaveBeenCalledOnce()
    expect(describeCells(gapMeshes()[0]!).cells).toEqual([[5.5, 0.5, 0.5, 1], [6.5, 0.5, 0.5, 1]])
  })

  it('draws nothing when the viewer is closed while three is loading', async () => {
    const { unmount } = await open(block, GEO, { '/coverage-gaps': [cell(1)] })
    const toggle = await knownGaps()
    const add = vi.spyOn(viewer.threeScene, 'add')
    fireEvent.click(toggle)
    unmount()
    await settled()
    expect(add).not.toHaveBeenCalled()
  })
})

it('explains camera-only results without attempting to open a splat', async () => {
  useMapStore.setState({ selectedSessionId: 4 })
  const fetchMock = mockApi((url) => asksForRuns(url)
    ? jsonResponse([{ id: 9, session_id: 4, status: 'complete', step: 'colmap_only' }])
    : jsonResponse({ workflows: [] }))
  renderWithQuery(<SplatViewerTab />)
  await screen.findByText('Photos placed, but no 3D scene: no splat trainer is installed.')
  expect(fetchMock.mock.calls.some(([url]) => url.startsWith('/reconstruction/9/'))).toBe(false)
  await userEvent.click(screen.getByRole('button', { name: 'Open Activity' }))
  expect(useMapStore.getState().requestedTab).toBe('jobs')
})

it('opens an older scene and omits the newer camera-only run from the picker', async () => {
  useMapStore.setState({ selectedSessionId: 4, targetReconstructionId: 9 })
  const fetchMock = mockApi((url) => {
    if (asksForRuns(url)) return jsonResponse([
      { id: 9, session_id: 4, status: 'complete', step: 'colmap_only', preset: 'full', frames_used: 3 },
      { id: 8, session_id: 4, status: 'complete', step: 'done', preset: 'quick', frames_used: 3 },
    ])
    if (url === '/system/resources') return jsonResponse({ workflows: [] })
    if (url.endsWith('/annotations') || url.endsWith('/measurements')) return jsonResponse([])
    return jsonResponse(null)
  })
  renderWithQuery(<SplatViewerTab />)
  await userEvent.click(await shownRun('Run 8, quick'))
  expect(screen.getByRole('button', { name: /^Run 8, quick.*3 photos$/ })).toBeTruthy()
  expect(screen.queryByText(/^Run 9/)).toBeNull()
  expect(fetchMock.mock.calls.some(([url]) => url === '/reconstruction/8/status')).toBe(true)
  expect(fetchMock.mock.calls.some(([url]) => url.startsWith('/reconstruction/9/'))).toBe(false)
})
