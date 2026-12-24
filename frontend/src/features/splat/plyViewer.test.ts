// @vitest-environment jsdom
// level: unit; area: reconstruction-splat
// These run the installed library's own Viewer: mocks with made-up member names hid
// that overlays were added to a property it does not have.
import { Viewer } from '@mkkellogg/gaussian-splats-3d'
import { Group, InstancedMesh, Mesh, BufferGeometry, MeshBasicMaterial, Object3D, Scene, Vector3 } from 'three'
import type { Vector2 } from 'three'
import { beforeEach, expect, it, vi } from 'vitest'
import {
  addOverlay, drawOverlaysOnTop, lookAtPoint, moveCamera, releaseWindowKeys, rememberFirstView,
  respectReducedMotion, setClickToFocus, setRendering,
} from './plyViewer'
import type { SplatViewerHandle } from './plyViewer'

interface LibraryViewer extends SplatViewerHandle {
  onMouseDown(): void
  onMouseUp(event: { offsetX: number; offsetY: number }): void
  updateCameraTransition(time: number): void
  shouldRender(): boolean
  renderNextFrame: boolean
  raycaster: { setFromCameraAndScreenPosition(): void; intersectSplatMesh(mesh: unknown, hits: unknown[]): void }
}

const rendered: { object: Object3D; visible: boolean; cleared: boolean }[] = []
let viewer: LibraryViewer

beforeEach(() => {
  rendered.length = 0
  const renderer = {
    domElement: document.createElement('canvas'),
    autoClear: true,
    getSize: (v: Vector2) => v.set(100, 100),
    getPixelRatio: () => 1,
    getContext: () => ({}),
    setPixelRatio() {},
    setSize() {},
    xr: {},
    render(object: Object3D) {
      rendered.push({ object, visible: object.visible, cleared: this.autoClear })
    },
  }
  viewer = new Viewer({
    rootElement: document.createElement('div'), renderer, selfDrivenMode: false, sharedMemoryForWorkers: false,
  })
  viewer.raycaster = {
    setFromCameraAndScreenPosition() {},
    intersectSplatMesh: (_mesh, hits) => { hits.push({ origin: new Vector3(5, 5, 5) }) },
  }
})

function click() {
  viewer.onMouseDown()
  viewer.onMouseUp({ offsetX: 10, offsetY: 10 })
}

it('stops clicks from swinging the camera, and lets them again afterwards', () => {
  click()
  expect(viewer.transitioningCameraTarget).toBe(true)

  // A swing already under way stops where it is.
  setClickToFocus(viewer, false)
  const before = viewer.camera.quaternion.clone()
  viewer.updateCameraTransition(1e9)
  expect(viewer.camera.quaternion.equals(before)).toBe(true)

  click()
  expect(viewer.transitioningCameraTarget).toBe(false)

  setClickToFocus(viewer, true)
  click()
  expect(viewer.transitioningCameraTarget).toBe(true)
})

it('adds overlays to the scene the library renders and repaints for each change', () => {
  const geometry = new BufferGeometry()
  const material = new MeshBasicMaterial()
  const disposed = [vi.spyOn(geometry, 'dispose'), vi.spyOn(material, 'dispose')]
  const group = new Group().add(new Mesh(geometry, material))

  const remove = addOverlay(viewer, group)
  expect(viewer.threeScene).toBeInstanceOf(Scene)
  expect(viewer.threeScene.children).toContain(group)
  expect(viewer.renderNextFrame).toBe(true)

  viewer.renderNextFrame = false
  remove()
  expect(viewer.threeScene.children).not.toContain(group)
  expect(viewer.renderNextFrame).toBe(true)
  for (const spy of disposed) expect(spy).toHaveBeenCalledOnce()
})

it('releases the instance buffers of an overlay', () => {
  const mesh = new InstancedMesh(new BufferGeometry(), new MeshBasicMaterial(), 3)
  // The renderer deletes the instance matrix buffer when this event fires.
  const released = vi.fn()
  mesh.addEventListener('dispose', released)
  addOverlay(viewer, new Group().add(mesh))()
  expect(released).toHaveBeenCalledOnce()
})

it('draws overlays after the splat, which would otherwise cover them', () => {
  drawOverlaysOnTop(viewer)
  addOverlay(viewer, new Group())
  Object.assign(viewer, { splatRenderReady: true })

  viewer.render()

  const last = rendered.at(-1)!
  expect(last).toEqual({ object: viewer.threeScene, visible: true, cleared: false })
  expect(rendered.filter((r) => r.object === viewer.threeScene && r.visible)).toHaveLength(1)
  expect(rendered.findIndex((r) => r.object === viewer.splatMesh)).toBeLessThan(rendered.length - 1)
  expect(viewer.threeScene.visible).toBe(true)
  expect(viewer.renderer.autoClear).toBe(true)
})

const press = (code: string) => window.dispatchEvent(new KeyboardEvent('keydown', { code, key: code }))

it('takes the library\'s keys off the window, and disposal still removes what is left', async () => {
  const roll = vi.spyOn(viewer.camera.up, 'transformDirection')
  press('ArrowLeft')
  expect(roll).toHaveBeenCalled()

  releaseWindowKeys(viewer)
  roll.mockClear()
  const before = viewer.camera.position.clone()
  for (const code of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'KeyG', 'KeyF']) press(code)
  expect(roll).not.toHaveBeenCalled()
  expect(viewer.camera.position).toEqual(before)
  const removed = vi.spyOn(window, 'removeEventListener')
  await expect(viewer.dispose()).resolves.not.toThrow()
  expect(removed.mock.calls.filter(([type, listener]) => type === 'keydown' && listener)).toEqual([])
})

it('orbits, pans, zooms and returns to the first view', () => {
  rememberFirstView(viewer)
  const { camera, controls } = viewer
  const first = { position: camera.position.clone(), target: controls.target.clone() }
  const distance = () => camera.position.distanceTo(controls.target)
  const radius = distance()

  moveCamera(viewer, 'ArrowLeft', false)
  expect(camera.position.equals(first.position)).toBe(false)
  expect(controls.target.equals(first.target)).toBe(true)
  expect(distance()).toBeCloseTo(radius, 6)

  moveCamera(viewer, 'ArrowRight', true)
  expect(controls.target.equals(first.target)).toBe(false)
  expect(distance()).toBeCloseTo(radius, 6)

  moveCamera(viewer, '+', false)
  expect(distance()).toBeLessThan(radius)
  moveCamera(viewer, '-', false)
  moveCamera(viewer, '-', false)
  expect(distance()).toBeGreaterThan(radius)

  moveCamera(viewer, '0', false)
  expect(camera.position.distanceTo(first.position)).toBeLessThan(1e-6)
  expect(controls.target.distanceTo(first.target)).toBeLessThan(1e-6)
  expect(moveCamera(viewer, 'g', false)).toBe(false)
})

it('centres the view on a point without changing the distance', () => {
  const distance = viewer.camera.position.distanceTo(viewer.controls.target)
  lookAtPoint(viewer, { x: 1, y: 0, z: 2 })
  expect(viewer.controls.target.toArray()).toEqual([1, 0, 2])
  expect(viewer.camera.position.distanceTo(viewer.controls.target)).toBeCloseTo(distance, 6)
})

it('moves to a clicked splat at once when motion is reduced', () => {
  respectReducedMotion(viewer)
  document.documentElement.setAttribute('data-reduced-motion', 'true')
  click()
  viewer.updateCameraTransition(0)
  expect(viewer.transitioningCameraTarget).toBe(false)
  expect(viewer.controls.target.toArray()).toEqual([5, 5, 5])
  document.documentElement.removeAttribute('data-reduced-motion')
})

it('stops drawing frames and starts again, once each way', () => {
  const start = vi.spyOn(viewer, 'start').mockImplementation(() => {})
  const stop = vi.spyOn(viewer, 'stop').mockImplementation(() => {})
  setRendering(viewer, true)
  expect(start).not.toHaveBeenCalled()
  setRendering(viewer, false)
  setRendering(viewer, false)
  setRendering(viewer, true)
  setRendering(viewer, true)
  expect(stop).toHaveBeenCalledOnce()
  expect(start).toHaveBeenCalledOnce()
})
