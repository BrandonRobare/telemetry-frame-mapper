// @vitest-environment jsdom
// level: unit; area: reconstruction-splat
// These run the installed library's own Viewer: mocks with made-up member names hid
// that overlays were added to a property it does not have.
import { Viewer } from '@mkkellogg/gaussian-splats-3d'
import { Group, InstancedMesh, Mesh, BufferGeometry, MeshBasicMaterial, Object3D, Scene, Vector3 } from 'three'
import type { Vector2 } from 'three'
import { beforeEach, expect, it, vi } from 'vitest'
import { addOverlay, drawOverlaysOnTop, setClickToFocus } from './plyViewer'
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
