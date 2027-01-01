// level: component; area: reconstruction-splat
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { InstancedBufferGeometry, Mesh, PerspectiveCamera, ShaderMaterial, Vector3, type Scene } from 'three'
import viewerSource from '@mkkellogg/gaussian-splats-3d/build/gaussian-splats-3d.module.js?raw'
import { asksForRuns, jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../../shared/stores/mapStore'
import SplatViewerTab from './SplatViewerTab'
import TeslaScene from '../tesla/TeslaScene'
import { mountPlyViewer } from './plyViewer'
import TeslaSceneInspector from './TeslaSceneInspector'
import type { TeslaManifest } from './teslaScene'

const shaderLine = viewerSource.split('\n').find((line) => line.includes('vec2 eigenVector1 ='))
const created = vi.fn()
const load = vi.fn().mockResolvedValue(undefined)
const start = vi.fn()
const dispose = vi.fn()

vi.mock('@mkkellogg/gaussian-splats-3d', () => ({
  SceneFormat: { Ply: 7 },
  SceneRevealMode: { Default: 0, Instant: 2 },
  Viewer: class {
    camera = new PerspectiveCamera()
    splatMesh = new Mesh(new InstancedBufferGeometry(), new ShaderMaterial({ vertexShader: shaderLine }))
    controls = { target: new Vector3(), update: vi.fn() }
    addSplatScene = load
    start = start
    dispose = dispose
    threeScene?: Scene
    renderer = { autoClear: true, render: vi.fn() }
    render = vi.fn()
    constructor(options: { threeScene?: Scene }) {
      this.threeScene = options.threeScene
      created(options, this)
    }
  },
}))

const manifest: TeslaManifest = {
  time_s: 1, count: 4, input_count: 5, bounds: [-1, -3, 1, 1, -1, 3],
  cameras: [{ time_s: 1, position: [-2.5, -1, 0], forward: [1, 0, 0], up: [0, -1, 0] }],
  excluded_layers: ['mover'], missing_ground_atlas: true,
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  useMapStore.setState({ selectedSessionId: null, requestedTab: null })
})

it('uses the normal PLY loader, tears down the static overlay and reopens DJI independently', async () => {
  dispose.mockResolvedValue(undefined)
  const fetchMock = mockApi(() => { throw new Error('Unexpected API request') })
  const tesla = render(<TeslaSceneInspector manifest={manifest} />)
  await screen.findByText(/Drag to orbit/)
  expect(String(load.mock.calls[0]![0])).toBe('/snapshot.ply')
  expect(load).toHaveBeenCalledWith(expect.any(Request), { streamView: true, format: 7 })
  expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
    'Overview', 'Front camera',
  ])
  expect(screen.queryByText(/map|geo|height|measure/i)).toBeNull()
  expect(screen.getByText('Omitted · mover, ground atlas')).toBeTruthy()
  expect(fetchMock).not.toHaveBeenCalled()
  const [{ threeScene }, viewer] = created.mock.calls[0]!
  expect(threeScene.children).toHaveLength(1)
  // The library blends the splat over threeScene, so the path is drawn again after it.
  viewer.render()
  expect(viewer.renderer.render).toHaveBeenLastCalledWith(threeScene, viewer.camera)
  expect(created.mock.calls[0]![0].sceneRevealMode).toBe(2)
  expect(viewer.splatMesh.material.vertexShader).toContain('vec2(eigenValue1 - d, b)')
  const quad = viewer.splatMesh.geometry
  quad.setIndex([0, 1, 2, 0, 2, 3])
  quad.instanceCount = 4
  quad.setDrawRange(0, 4)
  viewer.splatMesh.onBeforeRender(null, null, null, quad)
  expect(quad.drawRange.count).toBe(6)
  expect(quad.instanceCount).toBe(4)
  await userEvent.click(screen.getByRole('button', { name: 'Front camera' }))
  expect(threeScene.children[0].visible).toBe(false)
  expect(viewer.camera.position.toArray()).toEqual([-2.5, -1, 0])
  expect(viewer.controls.target.toArray()).toEqual([-1.5, -1, expect.closeTo(0)])
  await userEvent.click(screen.getByRole('checkbox', { name: 'Camera path' }))
  expect(threeScene.children[0].visible).toBe(true)
  tesla.unmount()
  expect(threeScene.children).toHaveLength(0)
  expect(dispose).toHaveBeenCalledOnce()

  useMapStore.setState({ selectedSessionId: 4 })
  mockApi((url) => {
    if (asksForRuns(url)) return jsonResponse([
      { id: 8, session_id: 4, status: 'complete', preset: 'quick', progress_pct: 100 },
    ])
    if (url.endsWith('/annotations') || url.endsWith('/measurements')) return jsonResponse([])
    if (url === '/system/resources') return jsonResponse({ workflows: [] })
    return jsonResponse(null)
  })
  const dji = renderWithQuery(<SplatViewerTab />)
  await waitFor(() => expect(start).toHaveBeenCalledTimes(2))
  expect(String(load.mock.lastCall![0])).toBe('/reconstruction/8/splat?lod=preview')
  expect(load).toHaveBeenLastCalledWith(expect.any(Request), {
    streamView: true, format: 7,
  })
  const [options, secondViewer] = created.mock.calls[1]!
  expect(secondViewer).not.toBe(viewer)
  expect(secondViewer.splatMesh.material.vertexShader).toBe(shaderLine)
  expect(options.threeScene).toBeUndefined()
  expect(options.sceneRevealMode).toBe(0)
  expect(options.integerBasedSort).toBe(false) // whole numbers overflow for distant sky
  expect(options.cameraUp).toEqual([0, -1, 0])
  expect(options.initialCameraPosition).toEqual([0, -1, -3])
  expect(options.initialCameraLookAt).toEqual([0, 0, 0])
  dji.unmount()
  expect(dispose).toHaveBeenCalledTimes(2)
})

it('disposes pending downloads without starting a stale render loop', async () => {
  let finish!: () => void
  const pending = new Promise<void>((resolve) => { finish = resolve })
  load.mockReturnValueOnce(pending)
  dispose.mockResolvedValueOnce(undefined)
  const review = render(<TeslaSceneInspector manifest={manifest} />)
  await waitFor(() => expect(load).toHaveBeenCalledOnce())
  review.unmount()
  finish()
  await pending
  expect(dispose).toHaveBeenCalledOnce()
  expect(start).not.toHaveBeenCalled()
})

it('disposes the viewer after a failed load and leaves camera controls disabled', async () => {
  load.mockRejectedValueOnce(new Error('PLY load failed'))
  dispose.mockResolvedValueOnce(undefined)
  render(<TeslaSceneInspector manifest={manifest} />)
  expect((await screen.findByRole('alert')).textContent).toBe('PLY load failed')
  expect(dispose).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: 'Overview' }).hasAttribute('disabled')).toBe(true)
})

// Like AbortablePromise in the viewer, only .catch handles rejection.
function missingFile() {
  return { then: () => ({ catch: (fail: (error: Error) => void) => fail(new Error('File missing')) }) }
}

it.each([
  ['drone', <SplatViewerTab />, 'The scene could not be opened: File missing'],
  ['Tesla', <TeslaScene visible />, 'The scene could not be opened.'],
] as const)('ends loading when a %s scene file is missing', async (_, tab, error) => {
  useMapStore.setState({ selectedSessionId: 4 })
  load.mockReturnValueOnce(missingFile())
  dispose.mockResolvedValueOnce(undefined)
  mockApi((url) => {
    if (asksForRuns(url)) return jsonResponse([{ id: 8, session_id: 4, status: 'complete' }])
    if (url.endsWith('/scenes')) return jsonResponse({ scenes: [{ id: 8, state: 'complete' }] })
    if (url.endsWith('/view')) return jsonResponse({
      cameras: [{ ...manifest.cameras[0], t_us: 0 }], background: null, pictures_without_moving_cars: null,
    })
    if (url.endsWith('/annotations') || url.endsWith('/measurements')) return jsonResponse([])
    if (url === '/system/resources') return jsonResponse({ workflows: [] })
    return jsonResponse(null)
  })
  renderWithQuery(tab)
  await screen.findByText(error)
  expect(screen.queryByText(/Loading (splat|the scene)/)).toBeNull()
  expect(start).not.toHaveBeenCalled()
  expect(dispose).toHaveBeenCalledOnce()
})

it('ignores a download rejection after leaving the scene', async () => {
  let fail!: (error: Error) => void
  load.mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject }))
  dispose.mockResolvedValueOnce(undefined)
  const onError = vi.fn()
  const leave = mountPlyViewer(document.createElement('div'), '/snapshot.ply', { onError, onReady: vi.fn() })
  await waitFor(() => expect(load).toHaveBeenCalledOnce())
  leave()
  fail(new Error('Aborted'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(dispose).toHaveBeenCalledOnce()
  expect(start).not.toHaveBeenCalled()
  expect(onError).not.toHaveBeenCalled()
})
