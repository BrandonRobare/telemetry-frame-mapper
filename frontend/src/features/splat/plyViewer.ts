import type {
  Camera, InstancedBufferGeometry, Material, Mesh, Object3D, Scene, ShaderMaterial, Texture, Vector3,
  Vector3Tuple, WebGLRenderer,
} from 'three'

export interface PlyCamera {
  initialCameraPosition: Vector3Tuple
  initialCameraLookAt: Vector3Tuple
  cameraUp: Vector3Tuple
}

/** The operations the app calls on the splat library's Viewer. plyViewer.test.ts checks them. */
export interface SplatViewerHandle {
  camera: Camera
  /** Drawn by the library with the splat; there is no `scene`. */
  threeScene: Scene
  renderer: WebGLRenderer
  splatMesh: Mesh<InstancedBufferGeometry, ShaderMaterial>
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
  addSplatScene(url: string, options: { streamView: boolean; format: number }): Promise<void>
  start(): void
  dispose(): Promise<void>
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
    if (!threeScene || !renderer) return
    threeScene.visible = false
    renderSplat.call(viewer)
    threeScene.visible = true
    const { autoClear } = renderer
    renderer.autoClear = false
    renderer.render(threeScene, camera)
    renderer.autoClear = autoClear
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
    })
    viewer = instance
    if (!options.threeScene) drawOverlaysOnTop(instance)
    await instance.addSplatScene(url, { streamView: true, format: SceneFormat.Ply })
    if (cancelled) return
    instance.start()
    options.onReady(instance)
  }

  load().catch((error: unknown) => {
    if (cancelled) return
    dispose()
    options.onError(error instanceof Error ? error.message : 'Failed to load splat viewer')
  })
  return dispose
}
