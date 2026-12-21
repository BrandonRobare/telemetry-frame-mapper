import type { Camera, InstancedBufferGeometry, Mesh, Scene, ShaderMaterial, Vector3, Vector3Tuple } from 'three'

export interface PlyCamera {
  initialCameraPosition: Vector3Tuple
  initialCameraLookAt: Vector3Tuple
  cameraUp: Vector3Tuple
}

export interface PlyViewer {
  camera: Camera
  splatMesh: Mesh<InstancedBufferGeometry, ShaderMaterial>
  controls: { target: Vector3; update(): void }
  addSplatScene(url: string, options: { streamView: boolean; format: number }): Promise<void>
  start(): void
  dispose(): Promise<void>
}

interface PlyOptions {
  camera?: PlyCamera
  threeScene?: Scene
  revealImmediately?: boolean
  onReady(viewer: PlyViewer): void
  onError(message: string): void
}

export function mountPlyViewer(rootElement: HTMLElement, url: string, options: PlyOptions) {
  let cancelled = false
  let viewer: PlyViewer | undefined

  function dispose() {
    cancelled = true
    // Disposing can reject while the library aborts a pending download.
    void viewer?.dispose().catch(() => {})
    viewer = undefined
  }

  async function load() {
    const { Viewer, SceneFormat, SceneRevealMode } = await import('@mkkellogg/gaussian-splats-3d')
    if (cancelled) return

    const instance: PlyViewer = new Viewer({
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
