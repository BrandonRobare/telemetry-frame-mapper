/* A stand-in for the splat library, so tests run the app's own plyViewer around it.
   Use it from vi.mock('@mkkellogg/gaussian-splats-3d'). */
import { PerspectiveCamera, Scene, Vector3 } from 'three'
import { vi } from 'vitest'
import { asksForRuns, jsonResponse, mockApi } from './api'

export const viewers: FakeViewer[] = []

export class FakeViewer {
  threeScene = new Scene()
  camera = new PerspectiveCamera(50, 1, 0.1, 100)
  controls = {
    target: new Vector3(), update() {}, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }
  transitioningCameraTarget = false
  nextCameraTarget = new Vector3()
  keyDownListener = null
  url = ''
  addSplatScene = vi.fn(async (file: Request) => { this.url = String(file) })
  splatRenderReady = true
  splatMesh = { scenes: [{ splatBuffer: { of: 'preview' } }] }
  /** The download that goes on, for a test to move along and end. */
  download: { url: string; progress(percent?: number): void; finish(): void; fail(): void; abort(): void } | null = null
  downloadSplatSceneToSplatBuffer = (file: Request, _least: number, progress: (percent?: number) => void) => {
    const settle = {} as { finish(): void; fail(): void }
    const promise = new Promise<object>((resolve, reject) => {
      settle.finish = () => resolve({ of: 'full' })
      settle.fail = () => reject(new Error('Fetch failed'))
    })
    const abort = vi.fn(() => settle.fail())
    this.download = { url: String(file), progress, ...settle, abort }
    return Object.assign(promise, { abort })
  }
  addSplatBuffersToMesh = (buffers: object[]) => {
    this.splatMesh.scenes = buffers.map((splatBuffer) => ({ splatBuffer: splatBuffer as { of: string } }))
  }
  addSplatBuffers = vi.fn(async (buffers: object[]) => { this.addSplatBuffersToMesh(buffers) })
  start = vi.fn()
  stop = vi.fn()
  updateCameraTransition() {}
  render() {}
  forceRenderNextFrame() {}
  dispose = vi.fn(async () => { this.root.replaceChildren() })
  root: HTMLElement
  constructor({ rootElement }: { rootElement: HTMLElement }) {
    this.root = rootElement
    rootElement.appendChild(document.createElement('canvas'))
    this.camera.position.set(0, -1, -3)
    this.camera.up.set(0, -1, 0)
    viewers.push(this)
  }
}

export const library = { Viewer: FakeViewer, SceneFormat: { Ply: 0 }, SceneRevealMode: { Default: 0, Instant: 1 } }

/** jsdom has no canvas to draw on. Each letter is 7 px wide here; restoring all mocks takes it away. */
export function fakePen() {
  const pen = {
    fillText: vi.fn(), measureText: (text: string) => ({ width: text.length * 7 }),
    scale() {}, beginPath() {}, roundRect() {}, arc() {}, fill() {}, stroke() {},
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(pen as never)
  return pen
}

/** The start of a scene file with that many splats, all that is read before a download. */
export const sceneFile = (splats: number) => new Response(
  `ply\nformat binary_little_endian 1.0\nelement vertex ${splats}\n${
    Array.from({ length: 17 }, (_, i) => `property float p${i}\n`).join('')}end_header\n\u0001\u0002`,
  { status: 206 },
)

/** X is east, Y is down, Z is north; one scene unit is two metres. */
export const GEO = {
  scale: 2, rotation: [[1, 0, 0], [0, 0, 1], [0, -1, 0]], translation: [0, 0, 0],
  utm_zone: '17N', utm_origin: [500000, 4000000],
}

export const run = (id: number, status = 'complete', session_id = 4) => (
  { id, session_id, status, preset: 'quick', progress_pct: 100, frames_used: 3 }
)

type Answer = (url: string, init: RequestInit) => Response | Promise<Response> | undefined

/** The API of a session with one finished, located scene; *answer* overrides any of it. */
export function sceneApi(answer: Answer = () => undefined) {
  return mockApi((url, init) => {
    const own = answer(url, init)
    if (own) return own
    if (url === '/sessions/4') return jsonResponse({ id: 4, name: 'Roof', source: 'drone', photo_count: 3, usable_count: 3 })
    if (url.startsWith('/images?')) return jsonResponse([{ id: 1, filename: 'DJI_0001.JPG', latitude: 40, longitude: -75 }])
    if (asksForRuns(url)) return jsonResponse([run(8)])
    if (url.startsWith('/jobs/?status=running_gsplat')) return jsonResponse([])
    if (url === '/system/resources') return jsonResponse({ workflows: [] })
    if (url.endsWith('/geo-transform')) return jsonResponse(GEO)
    if (url === '/reconstruction/8/status') {
      return jsonResponse({ id: 8, status: 'complete', splat_path: 'splat.ply', frames_used: 3 })
    }
    if (url.endsWith('/annotations') || url.endsWith('/measurements') || url.startsWith('/footprints?')) {
      return jsonResponse([])
    }
    if (url === '/target-areas/') return jsonResponse([])
    if (url.startsWith('/reconstruction/frame-selection/')) return jsonResponse({ image_ids: [] })
    if (url.endsWith('/semantic-labels/status')) return jsonResponse({ id: 8, semantic_status: null })
    if (url.includes('/semantic-labels/overlay')) return new Response(new Uint8Array(4)) // no points
    if (url.endsWith('/splat?lod=preview')) return sceneFile(100_000)
    if (url.endsWith('/splat?lod=full')) return sceneFile(1_000_000)
    if (url.endsWith('/surface-point')) return jsonResponse({ point: [0, -6, 0] })
    if (url.endsWith('/surface-heights')) {
      const { points } = JSON.parse(String(init.body)) as { points: unknown[] }
      return jsonResponse({ median_height_m: 10, heights_m: points.map(() => 10) })
    }
    return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
  })
}
