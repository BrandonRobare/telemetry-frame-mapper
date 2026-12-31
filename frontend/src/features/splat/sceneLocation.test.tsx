// level: component; area: reconstruction-splat
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import SplatViewerTab from './SplatViewerTab'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, renderWithQuery } from '../../test/api'
import { GEO, fakePen, sceneApi, viewers } from '../../test/splatLibrary'

vi.mock('@mkkellogg/gaussian-splats-3d', async () => (await import('../../test/splatLibrary')).library)

const NO_LOCATION = 'This scene has no proven scale or location, so measuring is off. It needs photos with GPS, or ground control points.'
const TOOLS = [/Distance/, /Area/, /Profile/, /Volume/]
const tool = (name: RegExp) => screen.queryByRole('button', { name }) as HTMLButtonElement | null

beforeEach(() => { viewers.length = 0; fakePen(); useMapStore.setState({ selectedSessionId: 4 }) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); useMapStore.setState({ selectedSessionId: null }) })

function open(geo: () => Response | Promise<Response>, measurements: unknown[] = []) {
  sceneApi((url) => {
    if (url.endsWith('/geo-transform')) return geo()
    if (url === '/reconstruction/8/measurements') return jsonResponse(measurements)
    return undefined
  })
  return renderWithQuery(<SplatViewerTab />)
}
const OLD = { id: 1, reconstruction_id: 8, kind: 'area', value: 4, unit: 'm²', label: 'Pad', created_at: '2026-01-01T00:00:00Z', points: [{ x: 0, y: 0, z: 0 }] }

it.each([
  ['there is none', () => jsonResponse({ detail: 'Geo-transform not yet available' }, 404)],
  ['it has no zone', () => jsonResponse({ ...GEO, utm_zone: 'unknown' })],
])('says so and turns off measuring when %s', async (_name, geo) => {
  open(geo, [OLD])
  expect(await screen.findByText(NO_LOCATION)).toBeTruthy()
  for (const name of TOOLS) await waitFor(() => expect(tool(name)!.disabled).toBe(true))
  // Old ones stay listed, exportable and deletable.
  expect(await screen.findByRole('button', { name: 'Delete measurement Pad' })).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Measurements (CSV)' })).toBeTruthy()
})

it('says nothing while the location is still loading', async () => {
  open(() => new Promise<Response>(() => {}))
  await screen.findByRole('application')
  expect(screen.queryByText(NO_LOCATION)).toBeNull()
  for (const name of TOOLS) expect(tool(name)!.disabled).toBe(true)
})

it('tells a failed request apart from no location, and tries again', async () => {
  let fail = true
  open(() => (fail ? jsonResponse({ detail: 'database is locked' }, 500) : jsonResponse(GEO)))
  expect(await screen.findByText(/Could not check the scale and location of this scene/)).toBeTruthy()
  expect(screen.queryByText(NO_LOCATION)).toBeNull()
  for (const name of TOOLS) await waitFor(() => expect(tool(name)!.disabled).toBe(true))
  fail = false
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await waitFor(() => expect(tool(/Distance/)!.disabled).toBe(false))
  expect(screen.queryByText(/Could not check/)).toBeNull()
})

it('warns above a scene that may be tilted, and still lets it be measured', async () => {
  open(() => jsonResponse({ ...GEO, warning: 'The scene may be tilted.' }))
  expect((await screen.findByText('The scene may be tilted.')).closest('[role=status]')).toBeTruthy()
  await waitFor(() => expect(tool(/Distance/)!.disabled).toBe(false))
  expect(screen.queryByText(NO_LOCATION)).toBeNull()
})
