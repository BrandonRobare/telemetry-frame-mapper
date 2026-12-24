// level: component; area: reconstruction-splat
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Points } from 'three'
import SplatViewerTab from './SplatViewerTab'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, renderWithQuery } from '../../test/api'
import { sceneApi, viewers } from '../../test/splatLibrary'

vi.mock('@mkkellogg/gaussian-splats-3d', async () => (await import('../../test/splatLibrary')).library)

beforeEach(() => {
  viewers.length = 0
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ roundRect() {}, fill() {}, fillText() {} } as never)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 100, top: 50, width: 400, height: 200 } as DOMRect)
  useMapStore.setState({ selectedSessionId: 4 })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); useMapStore.setState({ selectedSessionId: null }) })

const rays: unknown[] = []
function open(annotations: unknown[] = []) {
  rays.length = 0
  sceneApi((url, init) => {
    if (url.endsWith('/annotations')) return jsonResponse(annotations)
    if (url.endsWith('/surface-point')) {
      rays.push(JSON.parse(String(init.body)))
      return jsonResponse({ point: [rays.length * 10, -6, 0] })
    }
    return undefined
  })
  return renderWithQuery(<SplatViewerTab />)
}
async function canvas() {
  await screen.findByRole('button', { name: 'Add Keyframe' })
  return screen.getByRole('application', { name: '3D scene of run #8' })
}
const start = async (name: RegExp) => {
  const button = await screen.findByRole('button', { name })
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
  await userEvent.click(button)
  const scene = await canvas()
  await waitFor(() => expect(scene.style.cursor).toBe('crosshair'))
  return scene
}
const corners = () => {
  const dots = viewers[0]!.threeScene.children.flatMap((g) => g.children).find((o) => o.type === 'Points') as Points | undefined
  return dots?.geometry.attributes.position!.count ?? 0
}

it('is one tab stop that names the run and describes its keys', async () => {
  open()
  const scene = await canvas()
  expect(scene.tabIndex).toBe(0)
  const help = document.getElementById(scene.getAttribute('aria-describedby')!)!
  for (const word of ['Arrow keys', 'Shift', '+', '−', '0', 'Enter', 'Escape']) expect(help.textContent).toContain(word)
  expect(scene.querySelectorAll('[tabindex], button, a')).toHaveLength(0)
})

it('moves the camera only while the canvas has focus', async () => {
  open()
  const scene = await canvas()
  const at = () => viewers[0]!.camera.position.toArray()
  const first = at()
  for (const key of ['ArrowLeft', '+', '0']) fireEvent.keyDown(window, { key })
  fireEvent.keyDown(document.body, { key: 'ArrowLeft' })
  expect(at()).toEqual(first)

  scene.focus()
  await userEvent.keyboard('{ArrowLeft}')
  expect(at()).not.toEqual(first)
  await userEvent.keyboard('0')
  at().forEach((v, i) => expect(v).toBeCloseTo(first[i]!, 6))
  // A browser shortcut is not a camera key.
  fireEvent.keyDown(scene, { key: '+', ctrlKey: true })
  at().forEach((v, i) => expect(v).toBeCloseTo(first[i]!, 6))
  await userEvent.tab()
  expect(document.activeElement).not.toBe(scene)
})

it('places a point with Enter where a click in the middle would, and says so', async () => {
  open()
  const scene = await start(/Area/)
  fireEvent.click(scene, { clientX: 300, clientY: 150, detail: 1 })
  await waitFor(() => expect(corners()).toBe(1))
  scene.focus()
  await userEvent.keyboard('{Enter}')
  await waitFor(() => expect(corners()).toBe(2))
  expect(rays).toHaveLength(2)
  expect(rays[1]).toEqual(rays[0])
  expect(screen.getByRole('status', { name: 'Scene messages' }).textContent).toContain('Point placed')
  expect(screen.getByTestId('crosshair')).toBeTruthy()
})

it.each([[/Area/, 3], [/Profile/, 2], [/Volume/, 3]])('finishes %s with a button', async (name, needed) => {
  open()
  const scene = await start(name)
  scene.focus()
  const finish = () => screen.getByRole('button', { name: 'Finish' }) as HTMLButtonElement
  for (let i = 0; i < needed; i += 1) {
    expect(finish().disabled).toBe(true)
    fireEvent.keyDown(scene, { key: 'Enter' })
    await waitFor(() => expect(corners()).toBe(i + 1))
  }
  await userEvent.click(finish())
  await waitFor(() => expect(scene.style.cursor).toBe(''))
  expect(screen.queryByRole('button', { name: 'Finish' })).toBeNull()
  expect(screen.queryByTestId('crosshair')).toBeNull()
  expect(document.activeElement).toBe(scene)
})

it('announces a finished measurement', async () => {
  open()
  const scene = await start(/Distance/)
  fireEvent.keyDown(scene, { key: 'Enter' })
  await waitFor(() => expect(corners()).toBe(1))
  fireEvent.keyDown(scene, { key: 'Enter' })
  await waitFor(() => expect(screen.getByRole('status', { name: 'Scene messages' }).textContent)
    .toMatch(/Distance: [\d.]+ m horizontal/))
})

it('leaves the tool with Escape', async () => {
  open()
  const scene = await start(/Distance/)
  fireEvent.keyDown(scene, { key: 'Enter' })
  await waitFor(() => expect(corners()).toBe(1))
  fireEvent.keyDown(scene, { key: 'Escape' })
  await waitFor(() => expect(scene.style.cursor).toBe(''))
  await waitFor(() => expect(corners()).toBe(0))
})

it('lists annotations as text, and turns the view to one', async () => {
  open([{ id: 1, label: 'Tank', color: '#ff0000', lat: 36.1442, lon: -81, alt_m: 10 }])
  await canvas()
  const before = viewers[0]!.controls.target.toArray()
  await userEvent.click(await screen.findByRole('button', { name: 'Show Tank in the scene' }))
  await waitFor(() => expect(viewers[0]!.controls.target.toArray()).not.toEqual(before))
})

it('takes focus without scrolling the page', async () => {
  sceneApi()
  renderWithQuery(<SplatViewerTab />)
  const scene = await canvas()
  const focus = vi.spyOn(scene, 'focus')
  fireEvent.pointerDown(scene)
  await userEvent.click(await screen.findByRole('button', { name: /Area/ }))
  await waitFor(() => expect(scene.style.cursor).toBe('crosshair'))
  scene.focus()
  focus.mockClear()
  fireEvent.pointerDown(scene)
  for (let i = 0; i < 3; i++) fireEvent.keyDown(scene, { key: 'Enter' })
  await waitFor(() => expect((screen.getByRole('button', { name: 'Finish' }) as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(screen.getByRole('button', { name: 'Finish' }))
  expect(focus.mock.calls).toEqual([[{ preventScroll: true }], [{ preventScroll: true }]])
})
