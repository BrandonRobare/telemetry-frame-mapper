import type {
  Camera, InstancedBufferGeometry, Material, Mesh, Object3D, Scene, ShaderMaterial, Texture, Vector3,
  Vector3Tuple, WebGLRenderer,
} from 'three'
import { prefersReducedMotion } from '../../shared/motion/reducedMotion'

export interface PlyCamera {
  initialCameraPosition: Vector3Tuple
  initialCameraLookAt: Vector3Tuple
  cameraUp: Vector3Tuple
}

/** The splats of a file, as the library keeps them. */
type SplatBuffer = object

/** The operations the app calls on the splat library's Viewer. plyViewer.test.ts checks them. */
export interface SplatViewerHandle {
  camera: Camera
  /** Drawn by the library with the splat; there is no `scene`. */
  threeScene: Scene
  renderer: WebGLRenderer
  splatMesh: Mesh<InstancedBufferGeometry, ShaderMaterial> & { scenes: { splatBuffer: SplatBuffer }[] }
  /** False from the start of a load until its splats are sorted. Until then the library draws nothing. */
  splatRenderReady: boolean
  controls: {
    target: Vector3
    update(): void
    addEventListener(type: 'change', listener: () => void): void
    removeEventListener(type: 'change', listener: () => void): void
  }
  /** Swings the camera to the clicked splat. An own property here hides the library's method. */
  onMouseClick?: () => void
  transitioningCameraTarget: boolean
  render(): void
  /** Otherwise the library only repaints when the camera moves. */
  forceRenderNextFrame(): void
  addSplatScene(file: Request, options: { streamView: boolean; format: number }): Promise<void>
  downloadSplatSceneToSplatBuffer(
    file: Request, leastAlpha: number, onProgress: (percent: number | undefined) => void,
    inSections: boolean, onSection: undefined, format: number,
  ): Promise<SplatBuffer> & { abort(reason: string): void }
  addSplatBuffers(
    buffers: SplatBuffer[], options: object[], finalBuild: boolean, showSpinner: boolean,
    showTreeSpinner: boolean, replace: boolean,
  ): Promise<void>
  /** The part of addSplatBuffers that can fail. */
  addSplatBuffersToMesh(...build: unknown[]): unknown
  start(): void
  stop(): void
  dispose(): Promise<void>
  /** The library's own shortcuts, which it listens for on the whole window. */
  keyDownListener: ((event: KeyboardEvent) => void) | null
  perspectiveControls?: { stopListenToKeyEvents(): void } | null
  orthographicControls?: { stopListenToKeyEvents(): void } | null
  nextCameraTarget: Vector3
  updateCameraTransition(time: number): void
}

interface PlyOptions {
  camera?: PlyCamera
  threeScene?: Scene
  revealImmediately?: boolean
  onReady(viewer: SplatViewerHandle): void
  onError(message: string): void
}

/** Turn the library's click-to-focus off while clicks place points, and on again after. */
export function setClickToFocus(viewer: SplatViewerHandle, enabled: boolean) {
  if (enabled) {
    delete viewer.onMouseClick
  } else {
    viewer.onMouseClick = () => {}
    viewer.transitioningCameraTarget = false
  }
}

/** Keys belong to the focused canvas, not to whatever is being typed elsewhere on the page. */
export function releaseWindowKeys(viewer: SplatViewerHandle) {
  if (viewer.keyDownListener) window.removeEventListener('keydown', viewer.keyDownListener)
  viewer.keyDownListener = null
  viewer.perspectiveControls?.stopListenToKeyEvents()
  viewer.orthographicControls?.stopListenToKeyEvents()
}

/** The library eases the camera towards a clicked splat; jump there when motion is reduced. */
export function respectReducedMotion(viewer: SplatViewerHandle) {
  const ease = viewer.updateCameraTransition
  viewer.updateCameraTransition = (time) => {
    if (viewer.transitioningCameraTarget && prefersReducedMotion()) {
      viewer.camera.lookAt(viewer.nextCameraTarget)
      viewer.controls.target.copy(viewer.nextCameraTarget)
      viewer.transitioningCameraTarget = false
      return
    }
    ease.call(viewer, time)
  }
}

const stopped = new WeakSet<SplatViewerHandle>()

/** A hidden scene draws nothing. The library's start would begin a second loop if repeated. */
export function setRendering(viewer: SplatViewerHandle, rendering: boolean) {
  if (rendering !== stopped.has(viewer)) return
  if (rendering) {
    stopped.delete(viewer)
    viewer.start()
  } else {
    stopped.add(viewer)
    viewer.stop()
  }
}

const firstViews = new WeakMap<SplatViewerHandle, { position: Vector3; target: Vector3; up: Vector3 }>()

export function rememberFirstView(viewer: SplatViewerHandle) {
  const { camera, controls } = viewer
  firstViews.set(viewer, {
    position: camera.position.clone(), target: controls.target.clone(), up: camera.up.clone(),
  })
}

const ORBIT_STEP = Math.PI / 36
const PAN_STEP = 0.05
const ZOOM_STEP = 0.85

/** Move the camera for one key press. False when the key is not a camera key. */
export function moveCamera(viewer: SplatViewerHandle, key: string, shift: boolean): boolean {
  const { camera, controls } = viewer
  const offset = camera.position.clone().sub(controls.target)
  const up = camera.up.clone().normalize()
  const right = up.clone().cross(offset).normalize()
  const x = key === 'ArrowLeft' ? -1 : key === 'ArrowRight' ? 1 : 0
  const y = key === 'ArrowUp' ? 1 : key === 'ArrowDown' ? -1 : 0

  if ((x || y) && shift) {
    const screenUp = offset.clone().cross(right).normalize()
    const move = right.multiplyScalar(x).add(screenUp.multiplyScalar(y))
      .multiplyScalar(offset.length() * PAN_STEP)
    camera.position.add(move)
    controls.target.add(move)
  } else if (x || y) {
    offset.applyAxisAngle(up, x * ORBIT_STEP).applyAxisAngle(right, -y * ORBIT_STEP)
    camera.position.copy(controls.target).add(offset)
  } else if (key === '+' || key === '=' || key === '-') {
    offset.multiplyScalar(key === '-' ? 1 / ZOOM_STEP : ZOOM_STEP)
    camera.position.copy(controls.target).add(offset)
  } else if (key === '0') {
    const first = firstViews.get(viewer)
    if (!first) return true
    camera.position.copy(first.position)
    controls.target.copy(first.target)
    camera.up.copy(first.up)
  } else {
    return false
  }
  camera.lookAt(controls.target)
  controls.update()
  return true
}

/** Turn the view to *point*, keeping the distance and direction it is seen from. */
export function lookAtPoint(viewer: SplatViewerHandle, point: { x: number; y: number; z: number }) {
  const { camera, controls } = viewer
  const offset = camera.position.clone().sub(controls.target)
  controls.target.set(point.x, point.y, point.z)
  camera.position.copy(controls.target).add(offset)
  camera.lookAt(controls.target)
  controls.update()
}

/** Show *overlay* over the splat; returns a function that removes and disposes it. */
export function addOverlay(viewer: SplatViewerHandle, overlay: Object3D): () => void {
  // The library drops its reference to the scene when it is disposed.
  const scene = viewer.threeScene
  scene.add(overlay)
  viewer.forceRenderNextFrame()
  return () => {
    scene.remove(overlay)
    overlay.traverse((object) => {
      const { geometry, material } = object as Partial<Mesh>
      geometry?.dispose()
      const drawn = material as (Material & { map?: Texture | null }) | undefined
      drawn?.map?.dispose()
      drawn?.dispose()
      // Instance matrices are a buffer of the mesh itself, not of its geometry.
      object.dispose()
    })
    viewer.forceRenderNextFrame()
  }
}

/**
 * The library draws threeScene first and blends the splat over it, which hides anything
 * on or under the ground. Draw it last instead.
 */
export function drawOverlaysOnTop(viewer: SplatViewerHandle) {
  const renderSplat = viewer.render
  viewer.render = () => {
    const { threeScene, renderer, camera } = viewer
    // Between two loads the last picture stays, instead of the overlays on nothing.
    if (!threeScene || !renderer || viewer.splatRenderReady === false) return
    threeScene.visible = false
    renderSplat.call(viewer)
    threeScene.visible = true
    const { autoClear } = renderer
    renderer.autoClear = false
    renderer.render(threeScene, camera)
    renderer.autoClear = autoClear
  }
}

/** The library hands this to `fetch`, where a plain address would go without the cookie of a shared
    page or the PIN if the API has another origin. Its error messages name the file by toString. */
const withCookies = (url: string) =>
  Object.assign(new Request(new URL(url, location.href), { credentials: 'include' }), { toString: () => url })

/** Shows *buffers* in place of the splats there are. */
function replaceSplats(viewer: SplatViewerHandle, buffers: SplatBuffer[]) {
  const build = viewer.addSplatBuffersToMesh
  return new Promise<void>((resolve, reject) => {
    // The library builds in a timer, where a failure would reach nobody.
    viewer.addSplatBuffersToMesh = (...args) => {
      try {
        return build.apply(viewer, args)
      } catch (error) {
        reject(error as Error)
        throw error
      }
    }
    viewer.addSplatBuffers(buffers, [], true, false, false, true).then(resolve, reject)
  }).finally(() => { viewer.addSplatBuffersToMesh = build })
}

/**
 * Loads all splats of the scene into the open view. Camera and overlays stay as they are, and
 * after a failure or `cancel` so do the splats. `cancel` is false when it comes too late.
 */
export function loadFullScene(
  viewer: SplatViewerHandle, url: string, onProgress: (percent: number | undefined) => void,
) {
  let stage: 'download' | 'build' | 'cancelled' = 'download'
  let abort = () => {}

  async function load() {
    const { SceneFormat } = await import('@mkkellogg/gaussian-splats-3d')
    if (stage === 'cancelled') return
    const download = viewer.downloadSplatSceneToSplatBuffer(withCookies(url), 1, (percent) => {
      if (stage === 'download') onProgress(percent)
    }, false, undefined, SceneFormat.Ply)
    abort = () => download.abort('cancelled')
    // AbortablePromise.then ignores the rejection callback supplied by await.
    const all = await new Promise<SplatBuffer>((resolve, reject) => { download.then(resolve).catch(reject) })
    if (stage !== 'download') return
    stage = 'build'
    const before = viewer.splatMesh.scenes.map((scene) => scene.splatBuffer)
    try {
      await replaceSplats(viewer, [all])
    } catch (error) {
      await replaceSplats(viewer, before)
      throw error
    }
  }

  return {
    done: load(),
    cancel() {
      if (stage !== 'download') return false
      stage = 'cancelled'
      abort()
      return true
    },
  }
}

export function mountPlyViewer(rootElement: HTMLElement, url: string, options: PlyOptions) {
  let cancelled = false
  let viewer: SplatViewerHandle | undefined

  function dispose() {
    cancelled = true
    // Disposing can reject while the library aborts a pending download.
    void viewer?.dispose().catch(() => {})
    viewer = undefined
  }

  async function load() {
    const { Viewer, SceneFormat, SceneRevealMode } = await import('@mkkellogg/gaussian-splats-3d')
    if (cancelled) return

    const instance: SplatViewerHandle = new Viewer({
      ...(options.camera ?? {
        cameraUp: [0, -1, 0],
        initialCameraPosition: [0, -1, -3],
        initialCameraLookAt: [0, 0, 0],
      }),
      rootElement,
      threeScene: options.threeScene,
      sceneRevealMode: options.revealImmediately ? SceneRevealMode.Instant : SceneRevealMode.Default,
      // SharedArrayBuffer requires COOP/COEP, unavailable on normal static hosts.
      sharedMemoryForWorkers: false,
      // The default whole-number sort overflows 2,147 units away and draws that sky over everything.
      integerBasedSort: false,
    })
    viewer = instance
    releaseWindowKeys(instance)
    respectReducedMotion(instance)
    drawOverlaysOnTop(instance)
    // AbortablePromise.then ignores the rejection callback supplied by await.
    await new Promise<void>((resolve, reject) => {
      instance.addSplatScene(withCookies(url), { streamView: true, format: SceneFormat.Ply }).then(resolve).catch(reject)
    })
    if (cancelled) return
    instance.start()
    rememberFirstView(instance)
    options.onReady(instance)
  }

  load().catch((error: unknown) => {
    if (cancelled) return
    dispose()
    options.onError(error instanceof Error ? error.message : 'Failed to load splat viewer')
  })
  return dispose
}
