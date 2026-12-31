// level: component; area: reconstruction-splat
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import type { ComponentProps } from 'react'
import { BufferGeometry, Material, PerspectiveCamera, Scene, Vector3 } from 'three'
import { useScene } from './scene'
import SplatCanvas from './SplatCanvas'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { fakePen } from '../../test/splatLibrary'
import type { Annotation } from '../../types/api'
import { downloadBlob } from '../../shared/utils/downloadBlob'
import { useToast } from '../../shared/hooks/useToast'

vi.mock('../../shared/utils/downloadBlob', () => ({ downloadBlob: vi.fn() }))

// The real plyViewer drives a fake library, so loading and disposal are the app's own.
const library = vi.hoisted(() => ({ viewers: [] as FakeViewer[] }))
interface FakeViewer {
  threeScene: Scene
  camera: PerspectiveCamera
  controls: { target: Vector3; update(): void; addEventListener: ReturnType<typeof vi.fn>; removeEventListener: ReturnType<typeof vi.fn> }
  finishLoading(): void
  start: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
}
vi.mock('@mkkellogg/gaussian-splats-3d', async () => {
  const three = await import('three')
  return {
    SceneFormat: { Ply: 0 },
    SceneRevealMode: { Default: 0, Instant: 1 },
    Viewer: class {
      threeScene = new three.Scene()
      camera = new three.PerspectiveCamera()
      controls = { target: new three.Vector3(), update() {}, addEventListener: vi.fn(), removeEventListener: vi.fn() }
      finishLoading = () => {}
      addSplatScene = () => new Promise<void>((resolve) => { this.finishLoading = resolve })
      start = vi.fn()
      stop = vi.fn()
      render() {}
      forceRenderNextFrame() {}
      dispose = vi.fn(async () => {})
      constructor() { library.viewers.push(this as unknown as FakeViewer) }
    },
  }
})

const GEO = {
  scale: 1, rotation: [[1, 0, 0], [0, 0, 1], [0, -1, 0]] as [[number, number, number], [number, number, number], [number, number, number]],
  translation: [0, 0, 0] as [number, number, number], utm_zone: '17N', utm_origin: [500000, 4000000] as [number, number],
}

/** Stands for the panels on the scene. */
function Panels() {
  const scene = useScene()
  if (!scene?.ready) return null
  return <>{scene.flythrough}<button type="button" onClick={() => scene.present()}>Present</button></>
}

function props(changes: Partial<ComponentProps<typeof SplatCanvas>> = {}): ComponentProps<typeof SplatCanvas> {
  return {
    reconstructionId: 8,
    coverageGaps: [{ x: 0, y: 0, z: 0, size: 1, level: 'thin' }],
    showCoverageGaps: true,
    semanticOverlay: { points: [{ x: 0, y: 0, z: 0, label: 0 }] },
    visibleSemanticClasses: new Set([0]),
    showSemanticOverlay: true,
    activeTool: 'none',
    geoTransform: GEO,
    annotations: [{ id: 1, label: 'Tank', color: '#ff0000', lat: 36.1, lon: -81, alt_m: 0 } as Annotation],
    onAnnotationCreated: () => {},
    measurePoints: [{ worldPos: { x: 0, y: 0, z: 0 }, gps: null }],
    measureMode: 'measure-dist',
    onMeasurePoint: () => {},
    onMeasureClose: () => {},
    drawing: 0,
    locateClick: null,
    presenting: false,
    onEnterPresentation: () => {},
    onExitPresentation: () => {},
    children: <Panels />,
    ...changes,
  }
}

let frames: FrameRequestCallback[] = []
beforeEach(() => {
  library.viewers.length = 0
  frames = []
  fakePen()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  mockApi(() => jsonResponse({}))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)))

async function mount(changes: Partial<ComponentProps<typeof SplatCanvas>> = {}) {
  const view = renderWithQuery(<SplatCanvas key={8} {...props(changes)} />)
  await waitFor(() => expect(library.viewers).toHaveLength(1))
  const rerender = (next: ComponentProps<typeof SplatCanvas>) => view.rerender(
    <QueryClientProvider client={view.client}><SplatCanvas key={next.reconstructionId} {...next} /></QueryClientProvider>,
  )
  return { ...view, rerender, viewer: library.viewers[0]! }
}

async function mountReady(changes: Partial<ComponentProps<typeof SplatCanvas>> = {}) {
  const view = await mount(changes)
  act(() => view.viewer.finishLoading())
  await screen.findByRole('button', { name: 'Add this view' })
  return view
}

/** Counts removals and disposals of everything now in the scene. */
function watch(scene: Scene) {
  const groups = [...scene.children]
  const owned = new Set<BufferGeometry | Material>()
  for (const group of groups) {
    group.traverse((object) => {
      const { geometry, material } = object as { geometry?: BufferGeometry; material?: Material & { map?: { dispose(): void } } }
      // Sprites share one geometry inside three.js, so each sprite disposes it once.
      if (geometry && object.type !== 'Sprite') owned.add(geometry)
      if (material) owned.add(material)
    })
  }
  const disposals = [...owned].map((resource) => vi.spyOn(resource, 'dispose'))
  const remove = vi.spyOn(scene, 'remove').mockClear()
  return { groups, disposals, remove }
}

function expectReleasedOnce({ groups, disposals, remove }: ReturnType<typeof watch>) {
  expect(remove.mock.calls.map(([group]) => group)).toHaveLength(groups.length)
  for (const group of groups) expect(remove).toHaveBeenCalledWith(group)
  for (const dispose of disposals) expect(dispose).toHaveBeenCalledOnce()
}

it.each<[string, Partial<ComponentProps<typeof SplatCanvas>>]>([
  ['measurement', { measurePoints: [{ worldPos: { x: 1, y: 0, z: 0 }, gps: null }] }],
  ['coverage gap', { coverageGaps: [{ x: 1, y: 0, z: 0, size: 1, level: 'sparse' }] }],
  ['semantic', { visibleSemanticClasses: new Set([0, 1]) }],
  ['annotation', { annotations: [{ id: 2, label: 'Roof', color: '#00ff00', lat: 36.2, lon: -81, alt_m: 1 } as Annotation] }],
])('replaces only the %s group when its data changes, and releases it once', async (_layer, change) => {
  const initial = props()
  const view = renderWithQuery(<SplatCanvas {...initial} />)
  await waitFor(() => expect(library.viewers).toHaveLength(1))
  const viewer = library.viewers[0]!
  act(() => viewer.finishLoading())
  await waitFor(() => expect(viewer.threeScene.children).toHaveLength(4))
  const before = [...viewer.threeScene.children]
  const remove = vi.spyOn(viewer.threeScene, 'remove')
  view.rerender(<QueryClientProvider client={view.client}><SplatCanvas {...initial} {...change} /></QueryClientProvider>)
  await settle()
  expect(remove).toHaveBeenCalledOnce()
  expect(before).toContain(remove.mock.calls[0]![0])
  expect(viewer.threeScene.children).toHaveLength(4)

  const all = watch(viewer.threeScene)
  view.unmount()
  await settle()
  expectReleasedOnce(all)
  expect(viewer.threeScene.children).toEqual([])
})

it('releases each resource once when the reconstruction is switched, then on unmount', async () => {
  const { viewer, rerender, unmount } = await mountReady({ followMap: true })
  await waitFor(() => expect(viewer.threeScene.children).toHaveLength(4))
  const first = watch(viewer.threeScene)

  rerender(props({ reconstructionId: 9 }))
  await waitFor(() => expect(library.viewers).toHaveLength(2))
  await settle()
  expectReleasedOnce(first)
  expect(viewer.dispose).toHaveBeenCalledOnce()
  expect(viewer.controls.removeEventListener).toHaveBeenCalledTimes(viewer.controls.addEventListener.mock.calls.length)

  unmount()
  await settle()
  expectReleasedOnce(first)
  expect(viewer.dispose).toHaveBeenCalledOnce()
  expect(library.viewers[1]!.dispose).toHaveBeenCalledOnce()
})

it('ignores a splat that finishes loading after a switch and an unmount', async () => {
  const errors = vi.spyOn(console, 'error')
  const { viewer, rerender, unmount } = await mount()
  rerender(props({ reconstructionId: 9 }))
  await waitFor(() => expect(library.viewers).toHaveLength(2))
  unmount()
  for (const late of library.viewers) late.finishLoading()
  await settle()
  for (const late of library.viewers) {
    expect(late.dispose).toHaveBeenCalledOnce()
    expect(late.start).not.toHaveBeenCalled()
    expect(late.threeScene.children).toEqual([])
  }
  expect(viewer.controls.addEventListener).not.toHaveBeenCalled()
  expect(errors).not.toHaveBeenCalled()
})

it('adds views, previews them, and steers the presentation from the keyboard', async () => {
  const enter = vi.fn()
  const exit = vi.fn()
  const { viewer, rerender, unmount } = await mountReady({ onEnterPresentation: enter, onExitPresentation: exit })
  viewer.camera.position.set(0, 0, 0)
  fireEvent.click(screen.getByRole('button', { name: 'Add this view' }))
  viewer.camera.position.set(10, 0, 0)
  fireEvent.click(screen.getByRole('button', { name: 'Add this view' }))
  expect(screen.getByText('2 views')).toBeTruthy()

  const run = (now: number) => act(() => { for (const frame of frames.splice(0)) frame(now) })
  frames = []
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  run(0)
  run(1500)
  expect(viewer.camera.position.x).toBeCloseTo(5, 6)
  run(3000)
  expect(viewer.camera.position.x).toBeCloseTo(10, 6)
  expect(await screen.findByText('Preview complete.')).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: 'Present' }))
  expect(enter).toHaveBeenCalledOnce()
  rerender(props({ presenting: true, onEnterPresentation: enter, onExitPresentation: exit }))
  run(0)
  expect(screen.getByText('1 / 2')).toBeTruthy()
  fireEvent.keyDown(window, { key: ' ' })
  run(100)
  expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy()
  fireEvent.keyDown(window, { key: 'ArrowRight' })
  run(200)
  expect(screen.getByText('2 / 2')).toBeTruthy()
  fireEvent.keyDown(window, { key: 'ArrowLeft' })
  run(300)
  expect(screen.getByText('1 / 2')).toBeTruthy()
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(exit).toHaveBeenCalledOnce()

  // The playback loop stops with the viewer.
  unmount()
  frames = []
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(exit).toHaveBeenCalledOnce()
  expect(cancelAnimationFrame).toHaveBeenCalled()
})

/** Frames that can really be cancelled, so a superseded loop shows up as a second one. */
function flightClock() {
  const pending = new Map<number, FrameRequestCallback>()
  let id = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { pending.set(++id, callback); return id })
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => { pending.delete(handle) })
  const run = (now: number) => act(async () => {
    const due = [...pending.values()]
    pending.clear()
    for (const frame of due) frame(now)
  })
  return { pending, run }
}

class FakeRecorder {
  static isTypeSupported = () => true
  state = 'inactive'
  ondataavailable: unknown = null
  onstop: (() => void) | null = null
  start() { this.state = 'recording' }
  stop() { this.state = 'inactive'; this.onstop?.() }
}

async function mountFlight(changes: Partial<ComponentProps<typeof SplatCanvas>> = {}) {
  vi.stubGlobal('MediaRecorder', FakeRecorder)
  vi.mocked(downloadBlob).mockClear()
  useToast.setState({ toasts: [] })
  const view = await mountReady(changes)
  const canvas = document.createElement('canvas')
  Object.assign(canvas, { captureStream: () => ({ getTracks: () => [] }) })
  screen.getByRole('application').append(canvas)
  view.viewer.camera.position.set(0, 0, 0)
  fireEvent.click(screen.getByRole('button', { name: 'Add this view' }))
  view.viewer.camera.position.set(10, 0, 0)
  fireEvent.click(screen.getByRole('button', { name: 'Add this view' }))
  return view
}

const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const toasts = () => useToast.getState().toasts.map((toast) => toast.message)

it.each(['Preview', 'Record in the browser', 'Present'])('lets %s take over from a running preview', async (next) => {
  const clock = flightClock()
  const view = await mountFlight()
  press('Preview')
  await clock.run(0)
  await clock.run(1500)
  press(next)
  expect(clock.pending.size).toBe(next === 'Present' ? 0 : 1)
  await settle()
  expect(screen.queryByText('Preview complete.')).toBeNull()
  view.unmount()
})

it('downloads a finished recording, once', async () => {
  const clock = flightClock()
  await mountFlight()
  press('Record in the browser')
  await clock.run(0)
  await clock.run(3000)
  expect(downloadBlob).toHaveBeenCalledExactlyOnceWith(expect.any(Blob), 'flythrough_8.mp4')
  expect(toasts()).toEqual([])
})

it.each(['another scene', 'leaving the page', 'a hidden panel'])('drops a recording cut off by %s and says so', async (cut) => {
  const clock = flightClock()
  const view = await mountFlight()
  press('Record in the browser')
  await clock.run(0)
  await clock.run(1500)
  if (cut === 'another scene') view.rerender(props({ reconstructionId: 9 }))
  else if (cut === 'a hidden panel') view.rerender(props({ visible: false }))
  else view.unmount()
  await settle()
  expect(downloadBlob).not.toHaveBeenCalled()
  expect(toasts()).toEqual(['Recording stopped. The unfinished video was not saved.'])
})

it('closes the label popover when another tool or scene is chosen', async () => {
  const located = { activeTool: 'annotate' as const, locateClick: () => ({ x: 0, y: 0, z: 0 }) }
  const view = await mountReady(located)
  const click = async () => {
    fireEvent.click(screen.getByRole('application'), { detail: 1 })
    await screen.findByText('New note')
  }
  await click()
  view.rerender(props({ ...located, activeTool: 'measure-dist', drawing: 1 }))
  await settle()
  expect(screen.queryByText('New note')).toBeNull()

  view.rerender(props({ ...located, drawing: 2 }))
  await click()
  view.rerender(props({ ...located, reconstructionId: 9, drawing: 2 }))
  await settle()
  expect(screen.queryByText('New note')).toBeNull()
})
