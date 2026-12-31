// level: component; area: reconstruction-splat
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import SplatViewerTab from './SplatViewerTab'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, renderWithQuery } from '../../test/api'
import { GEO, fakePen, sceneApi, viewers } from '../../test/splatLibrary'
import { worldToGps } from './useViewerCoords'
import type { GeoTransform } from '../../types/api'

vi.mock('@mkkellogg/gaussian-splats-3d', async () => (await import('../../test/splatLibrary')).library)
// Each click lands on the next of these, on the ground.
const nextClicks: { x: number; y: number; z: number }[] = []
vi.mock('./useViewerCoords', async (importOriginal) => {
  const castRay = async () => ({ worldPos: nextClicks.shift()!, screenPos: { x: 0, y: 0 } })
  return { ...(await importOriginal<typeof import('./useViewerCoords')>()), useRayCast: () => ({ castRay }) }
})

let pen: ReturnType<typeof fakePen>
beforeEach(() => {
  viewers.length = 0
  nextClicks.length = 0
  pen = fakePen()
  useMapStore.setState({ selectedSessionId: 4 })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); useMapStore.setState({ selectedSessionId: null }) })

interface Stored { id: number; reconstruction_id: number; kind: string; points: unknown[]; value: number; unit: string; label: string | null; created_at: string }

function api({ fail = false, held = [] as (() => void)[], hold = false, note = Promise.resolve() } = {}) {
  const stored: Stored[] = []
  const posts: Omit<Stored, 'id'>[] = []
  const fetchMock = sceneApi((url, init) => {
    if (url === '/reconstruction/8/annotations' && init.method === 'POST') return note.then(() => jsonResponse({}, 201))
    if (url === '/reconstruction/8/measurements' && init.method === 'POST') {
      const body = JSON.parse(String(init.body))
      posts.push(body)
      if (fail) return jsonResponse({ detail: 'Disk is full' }, 500)
      const save = () => {
        stored.push({ ...body, id: stored.length + 1, reconstruction_id: 8, created_at: '2026-03-04T12:00:00Z' })
        return jsonResponse(stored.at(-1), 201)
      }
      return hold ? new Promise<Response>((resolve) => held.push(() => resolve(save()))) : save()
    }
    if (url === '/reconstruction/8/measurements') return jsonResponse(stored)
    const deleted = /\/measurements\/(\d+)$/.exec(url)
    if (deleted && init.method === 'DELETE') {
      stored.splice(stored.findIndex((m) => m.id === Number(deleted[1])), 1)
      return jsonResponse({ ok: true })
    }
    return undefined
  })
  return { stored, posts, fetchMock }
}

async function canvas() {
  // Behind "Tools" where there is little room.
  await screen.findByRole('button', { name: /^(Reset view|Tools)$/ })
  return screen.getByRole('application', { name: /3D scene/ })
}
const tool = async (name: RegExp) => {
  const button = await screen.findByRole('button', { name })
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
  await userEvent.click(button)
  const scene = await canvas()
  await waitFor(() => expect(scene.style.cursor).toBe('crosshair'))
  return scene
}

// 30 m east, on level ground.
const LINE = [{ x: 0, y: -5, z: 0 }, { x: 15, y: -5, z: 0 }]
// 20 m by 20 m.
const SQUARE = [{ x: 0, y: -5, z: 0 }, { x: 10, y: -5, z: 0 }, { x: 10, y: -5, z: 10 }, { x: 0, y: -5, z: 10 }]

async function draw(name: RegExp, corners: typeof LINE, close = false) {
  const scene = await tool(name)
  nextClicks.push(...corners)
  corners.forEach(() => fireEvent.click(scene))
  if (close) fireEvent.doubleClick(scene)
  return scene
}

it('saves a distance in metres with scene and GPS positions, and lists it after a reload', async () => {
  const { posts, stored } = api()
  const first = renderWithQuery(<SplatViewerTab />)
  const scene = await draw(/Distance/, LINE)
  await userEvent.type(await screen.findByRole('textbox', { name: 'Name (optional)' }), 'North wall')
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(stored).toHaveLength(1))
  // The form is gone, so the scene has the keyboard. The saved one stays drawn in place of the drawing.
  await waitFor(() => expect(document.activeElement).toBe(scene))
  expect(screen.queryByRole('textbox')).toBeNull()
  await waitFor(() => expect(viewers[0]!.threeScene.children).toHaveLength(1))

  const sent = posts[0]!
  expect(sent).toMatchObject({ kind: 'distance', unit: 'm', label: 'North wall' })
  expect(sent.value).toBeCloseTo(30, 0)
  const gps = worldToGps(LINE[1]!, GEO as GeoTransform)!
  expect(sent.points[1]).toEqual({ ...LINE[1], lat: gps.lat, lon: gps.lon, alt: gps.alt })

  first.unmount()
  renderWithQuery(<SplatViewerTab />)
  const list = await screen.findByRole('list', { name: 'Measurements' })
  expect(within(list).getByText('North wall')).toBeTruthy()
  expect(list.textContent).toContain(`${sent.value.toFixed(1)} m`)
  expect(screen.getByRole('link', { name: 'Measurements (CSV)' }).getAttribute('href'))
    .toBe('/export/reconstructions/8/measurements.csv')
  expect(screen.getByRole('link', { name: 'Measurements (GeoJSON)' }).getAttribute('href'))
    .toBe('/export/reconstructions/8/measurements.geojson')
})

it('saves an area in square metres, once, however fast Save is pressed', async () => {
  const held: (() => void)[] = []
  const { posts, stored } = api({ hold: true, held })
  renderWithQuery(<SplatViewerTab />)
  await draw(/Area/, SQUARE, true)
  const save = await screen.findByRole('button', { name: 'Save' })
  fireEvent.click(save)
  fireEvent.click(save)
  await waitFor(() => expect(held).toHaveLength(1))
  held[0]!()
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull())
  expect(posts).toHaveLength(1)
  expect(stored[0]).toMatchObject({ kind: 'area', unit: 'm²', label: null })
  expect(stored[0]!.value).toBeGreaterThan(395)
  expect(stored[0]!.value).toBeLessThan(405)
  expect(stored[0]!.points).toHaveLength(4)
})

it('keeps the drawing when saving fails', async () => {
  api({ fail: true })
  renderWithQuery(<SplatViewerTab />)
  await draw(/Distance/, LINE)
  await userEvent.click(await screen.findByRole('button', { name: 'Save' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Disk is full')
  expect(viewers[0]!.threeScene.children).toHaveLength(1)
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
})

it('shows a saved measurement in the scene, and deletes it after asking', async () => {
  const { stored, posts } = api()
  stored.push({
    id: 1, reconstruction_id: 8, kind: 'distance', value: 12.3, unit: 'm', label: null, created_at: '2026-03-04T12:00:00Z',
    points: [{ x: 1, y: -5, z: 1, lat: 36, lon: -81, alt: 10 }, { x: 5, y: -5, z: 1, lat: 36, lon: -81, alt: 10 }],
  })
  renderWithQuery(<SplatViewerTab />)
  await canvas()
  // Drawn without being asked for, with its value.
  await waitFor(() => expect(viewers[0]!.threeScene.children).toHaveLength(1))
  expect(pen.fillText.mock.calls.at(-1)![0]).toBe('12.3 m')
  await userEvent.click(await screen.findByRole('button', { name: 'Show Distance in the scene' }))
  expect(viewers[0]!.controls.target.toArray()).toEqual([3, -5, 1])
  // It is already saved.
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()

  await userEvent.click(screen.getByRole('button', { name: 'Delete measurement Distance' }))
  await screen.findByRole('alertdialog')
  expect(stored).toHaveLength(1)
  await userEvent.click(screen.getByRole('button', { name: 'Delete measurement' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete measurement Distance' })).toBeNull())
  await waitFor(() => expect(viewers[0]!.threeScene.children).toHaveLength(0))
  expect(posts).toEqual([])
})

it.each([['Profile', /Profile/, LINE], ['Volume', /Volume/, SQUARE]])('offers no save for %s', async (_name, button, corners) => {
  api()
  renderWithQuery(<SplatViewerTab />)
  await draw(button, corners, true)
  await waitFor(() => expect(screen.queryByText('Reading surface heights…')).toBeNull())
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  expect(screen.getByText('Profile and volume results cannot be saved.')).toBeTruthy()
})

const says = () => screen.getByRole('status', { name: 'Scene messages' })
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement

it('shows the area so far, takes a corner back, and shows the value above Save', async () => {
  api()
  renderWithQuery(<SplatViewerTab />)
  const scene = await tool(/Area/)
  expect(says().textContent).toContain('Press the scene at each corner.')
  expect(button('Undo point').disabled).toBe(true)
  nextClicks.push(...SQUARE)
  for (let i = 0; i < 4; i++) fireEvent.click(scene)
  await waitFor(() => expect(says().textContent).toMatch(/^(39\d|40\d) m² horizontal, 4 corners/))

  await userEvent.click(button('Undo point'))
  await waitFor(() => expect(says().textContent).toMatch(/^(19\d|20\d) m² horizontal, 3 corners/))
  await userEvent.click(button('Undo point'))
  await waitFor(() => expect(says().textContent).toContain('2 of at least 3 corners'))
  expect(button('Finish').disabled).toBe(true)

  nextClicks.push(SQUARE[2]!)
  fireEvent.click(scene)
  await waitFor(() => expect(button('Finish').disabled).toBe(false))
  await userEvent.click(button('Finish'))
  await waitFor(() => expect(says().textContent).toMatch(/^Area: (19\d|20\d) m² horizontal$/))
  expect(button('Save')).toBeTruthy()
  // Once in the panel, so it is read out once.
  expect(screen.getAllByText(/m²/)).toHaveLength(1)
})

it('leaves a tool with Cancel, and turns it off when it is pressed again', async () => {
  api()
  renderWithQuery(<SplatViewerTab />)
  let scene = await tool(/Volume/)
  nextClicks.push(SQUARE[0]!)
  fireEvent.click(scene)
  await waitFor(() => expect(viewers[0]!.threeScene.children).toHaveLength(1))
  await userEvent.click(button('Cancel'))
  expect(document.activeElement).toBe(scene)
  expect(button('Look around').getAttribute('aria-pressed')).toBe('true')
  await waitFor(() => expect(viewers[0]!.threeScene.children).toHaveLength(0))
  expect(says().textContent).toBe('')

  scene = await tool(/Distance/)
  await userEvent.click(button('Distance'))
  expect(button('Distance').getAttribute('aria-pressed')).toBe('false')
  expect(scene.style.cursor).toBe('')
})

it('takes back the second point of a distance while it is still being placed', async () => {
  api()
  renderWithQuery(<SplatViewerTab />)
  const scene = await tool(/Distance/)
  nextClicks.push(...LINE, LINE[1]!)
  fireEvent.click(scene)
  fireEvent.click(scene)
  fireEvent.click(button('Undo point'))
  await waitFor(() => expect(says().textContent).toContain('1 of 2 points'))
  fireEvent.click(scene)
  expect(await screen.findByRole('button', { name: 'Save' })).toBeTruthy()
})

it('keeps a drawing that was begun while the note before it was being saved', async () => {
  let saved = () => {}
  const { fetchMock } = api({ note: new Promise<void>((resolve) => { saved = resolve }) })
  renderWithQuery(<SplatViewerTab />)
  const scene = await tool(/Annotate/)
  nextClicks.push(...SQUARE)
  fireEvent.click(scene)
  await userEvent.type(await screen.findByRole('textbox', { name: 'Label' }), 'Tank{Enter}')
  expect(button('Look around').getAttribute('aria-pressed')).toBe('true')
  await tool(/Area/)
  fireEvent.click(scene)
  fireEvent.click(scene)
  await waitFor(() => expect(says().textContent).toContain('2 of at least 3 corners'))

  const lists = () => fetchMock.mock.calls.filter(([url, init]) => url.endsWith('/annotations') && !init?.method)
  expect(lists()).toHaveLength(1)
  act(saved)
  await waitFor(() => expect(lists()).toHaveLength(2))
  expect(says().textContent).toContain('2 of at least 3 corners')
  expect(button('Area').getAttribute('aria-pressed')).toBe('true')
})

it('keeps the name, and saves only once, while another panel lies over it', async () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 700))
  const held: (() => void)[] = []
  const { posts } = api({ hold: true, held })
  renderWithQuery(<SplatViewerTab />)
  await userEvent.click(await screen.findByRole('button', { name: 'Tools' }))
  await draw(/Area/, SQUARE, true)
  await userEvent.type(await screen.findByRole('textbox', { name: 'Name (optional)' }), 'Roof')
  await userEvent.click(button('Notes'))
  expect(screen.queryByRole('textbox')).toBeNull()
  await userEvent.click(button('Close Notes and measurements'))
  expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Roof')

  await userEvent.click(button('Save'))
  const notes = button('Notes')
  await userEvent.click(notes)
  act(() => held[0]!())
  expect(await screen.findByText('Roof')).toBeTruthy()
  // Whoever reads the notes by now keeps the keyboard.
  expect(document.activeElement).toBe(notes)
  await userEvent.click(button('Close Notes and measurements'))
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  expect(posts).toHaveLength(1)
})
