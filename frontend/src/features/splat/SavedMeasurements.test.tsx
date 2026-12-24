// level: component; area: reconstruction-splat
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Line } from 'three'
import SplatViewerTab from './SplatViewerTab'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, renderWithQuery } from '../../test/api'
import { sceneApi, viewers } from '../../test/splatLibrary'
import { worldToGps } from './useViewerCoords'
import { GEO } from '../../test/splatLibrary'
import type { GeoTransform } from '../../types/api'

vi.mock('@mkkellogg/gaussian-splats-3d', async () => (await import('../../test/splatLibrary')).library)
// Each click lands on the next of these, on the ground.
const nextClicks: { x: number; y: number; z: number }[] = []
vi.mock('./useViewerCoords', async (importOriginal) => {
  const castRay = async () => ({ worldPos: nextClicks.shift()!, screenPos: { x: 0, y: 0 } })
  return { ...(await importOriginal<typeof import('./useViewerCoords')>()), useRayCast: () => ({ castRay }) }
})

beforeEach(() => {
  viewers.length = 0
  nextClicks.length = 0
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ roundRect() {}, fill() {}, fillText() {} } as never)
  useMapStore.setState({ selectedSessionId: 4 })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); useMapStore.setState({ selectedSessionId: null }) })

interface Stored { id: number; reconstruction_id: number; kind: string; points: unknown[]; value: number; unit: string; label: string | null; created_at: string }

function api({ fail = false, held = [] as (() => void)[], hold = false } = {}) {
  const stored: Stored[] = []
  const posts: Omit<Stored, 'id'>[] = []
  const fetchMock = sceneApi((url, init) => {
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
  await screen.findByRole('button', { name: 'Add Keyframe' })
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
  await draw(/Distance/, LINE)
  await userEvent.type(await screen.findByRole('textbox', { name: 'Name (optional)' }), 'North wall')
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(stored).toHaveLength(1))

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
  expect(list.textContent).toContain(new Date('2026-03-04T12:00:00Z').toLocaleDateString())
  expect(screen.getByRole('link', { name: /Export measurements CSV/ }).getAttribute('href'))
    .toBe('/export/reconstructions/8/measurements.csv')
  expect(screen.getByRole('link', { name: /Export measurements GeoJSON/ }).getAttribute('href'))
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
  await userEvent.click(await screen.findByRole('button', { name: 'Show Distance in the scene' }))
  await waitFor(() => expect(viewers[0]!.threeScene.children).toHaveLength(1))
  const line = viewers[0]!.threeScene.children[0]!.children[0] as Line
  expect(Array.from(line.geometry.attributes.position!.array)).toEqual([1, -5, 1, 5, -5, 1])
  expect(viewers[0]!.controls.target.toArray()).toEqual([3, -5, 1])
  // It is already saved.
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()

  await userEvent.click(screen.getByRole('button', { name: 'Delete measurement Distance' }))
  await screen.findByRole('alertdialog')
  expect(stored).toHaveLength(1)
  await userEvent.click(screen.getByRole('button', { name: 'Delete measurement' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete measurement Distance' })).toBeNull())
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
