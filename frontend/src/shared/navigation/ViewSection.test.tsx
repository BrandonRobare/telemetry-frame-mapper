// level: component; area: frontend-shared
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import userEvent from '@testing-library/user-event'
import type { Line } from 'three'
import ViewSection from './ViewSection'
import { useMapStore } from '../stores/mapStore'
import { asksForRuns, renderWithQuery } from '../../test/api'
import { sceneApi, viewers } from '../../test/splatLibrary'

vi.mock('@mkkellogg/gaussian-splats-3d', async () => (await import('../../test/splatLibrary')).library)

type Panel = 'splat' | 'map' | 'side-by-side'

let fetchMock: ReturnType<typeof sceneApi>
beforeEach(() => {
  viewers.length = 0
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ roundRect() {}, fill() {}, fillText() {} } as never)
  fetchMock = sceneApi()
  useMapStore.setState({ selectedSessionId: 4 })
})
afterEach(() => {
  cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks()
  useMapStore.setState({ selectedSessionId: null, requestedTab: null, syncedViewport: null })
})

async function open(first: Panel) {
  const view = renderWithQuery(<ViewSection screen={first} onImport={() => {}} />)
  const show = (panel: Panel) => view.rerender(
    <QueryClientProvider client={view.client}><ViewSection screen={panel} onImport={() => {}} /></QueryClientProvider>,
  )
  return { ...view, show }
}

/** The canvas, once the splat is loaded. */
async function canvas() {
  await screen.findByRole('button', { name: 'Add Keyframe' })
  return screen.getByRole('application', { name: /3D scene of run #8/ })
}
const mapPanel = () => document.querySelector('.leaflet-container')
const hidden = (element: Element) => element.closest('[hidden]') !== null

it('keeps one viewer, its camera and the drawing across all three panels', async () => {
  const view = await open('splat')
  const scene = await canvas()
  expect(mapPanel()).toBeNull()
  const viewer = viewers[0]!
  viewer.camera.position.set(3, -4, -5)

  await userEvent.click(await screen.findByRole('button', { name: /Area/ }))
  await waitFor(() => expect(scene.style.cursor).toBe('crosshair'))
  fireEvent.click(scene)
  await waitFor(() => expect(viewer.threeScene.children).toHaveLength(1))

  view.show('map')
  await waitFor(() => expect(mapPanel()).not.toBeNull())
  expect(hidden(scene)).toBe(true)
  expect(viewer.stop).toHaveBeenCalledOnce()
  const map = mapPanel()!

  view.show('side-by-side')
  expect(hidden(scene)).toBe(false)
  expect(hidden(map)).toBe(false)
  expect(mapPanel()).toBe(map)
  expect(viewer.start).toHaveBeenCalledTimes(2)

  view.show('splat')
  expect(hidden(map)).toBe(true)
  expect(mapPanel()).toBe(map)
  expect(await canvas()).toBe(scene)
  expect(viewers).toHaveLength(1)
  expect(viewer.addSplatScene).toHaveBeenCalledOnce()
  expect(viewer.url).toContain('/reconstruction/8/splat?lod=preview')
  expect(viewer.camera.position.toArray()).toEqual([3, -4, -5])
  expect((viewer.threeScene.children[0]!.children[0] as Line).type).toBe('Points')
  expect(viewer.dispose).not.toHaveBeenCalled()

  view.unmount()
  expect(viewer.dispose).toHaveBeenCalledOnce()
})

it('does not load the scene before it is first shown', async () => {
  const view = await open('map')
  await waitFor(() => expect(mapPanel()).not.toBeNull())
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)))
  expect(viewers).toHaveLength(0)
  expect(fetchMock.mock.calls.some(([url]) => asksForRuns(url))).toBe(false)
  view.show('splat')
  await canvas()
  expect(viewers).toHaveLength(1)
})

it('lets go of a hidden scene when another session is chosen', async () => {
  const view = await open('splat')
  await canvas()
  view.show('map')
  act(() => { useMapStore.setState({ selectedSessionId: 5 }) })
  expect(viewers[0]!.dispose).toHaveBeenCalledOnce()
  expect(screen.queryByRole('application')).toBeNull()
})

it('stops a flythrough when the scene is hidden', async () => {
  const view = await open('splat')
  await canvas()
  const cancel = vi.spyOn(window, 'cancelAnimationFrame')
  await userEvent.click(await screen.findByRole('button', { name: 'Add Keyframe' }))
  await userEvent.click(screen.getByRole('button', { name: 'Add Keyframe' }))
  await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
  cancel.mockClear()
  view.show('map')
  expect(cancel).toHaveBeenCalled()
})

it('follows the 3D camera on the map only side by side', async () => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { queueMicrotask(() => callback(0)); return 1 })
  const view = await open('splat')
  await canvas()
  expect(useMapStore.getState().syncedViewport).toBeNull()
  view.show('side-by-side')
  await waitFor(() => expect(useMapStore.getState().syncedViewport).toMatchObject({ source: '3d' }))
})

it('says why the map does not follow a scene with no location', async () => {
  fetchMock = sceneApi((url) => (url.endsWith('/geo-transform')
    ? new Response('{"detail":"Geo-transform not yet available"}', { status: 404, headers: { 'content-type': 'application/json' } })
    : undefined))
  await open('side-by-side')
  expect(await screen.findByText(/The map does not follow the camera/)).toBeTruthy()
  await waitFor(() => expect(mapPanel()).not.toBeNull())
})

it('keeps the scene when the map fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  fetchMock = sceneApi((url) => (url === '/sessions/4' ? new Response('{"id":4,"name":{}}', { headers: { 'content-type': 'application/json' } }) : undefined))
  await open('side-by-side')
  expect(await screen.findByText(/This screen failed to render/)).toBeTruthy()
  expect(await canvas()).toBeTruthy()
})

it('says a session without a scene has none, and links to Reconstruct', async () => {
  fetchMock = sceneApi((url) => (asksForRuns(url) ? new Response('[]', { headers: { 'content-type': 'application/json' } }) : undefined))
  await open('splat')
  expect(await screen.findByText('No reconstructions for this session. Start one in Reconstruct.')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Open Reconstruct' }))
  expect(useMapStore.getState().requestedTab).toBe('reconstruct')
})
