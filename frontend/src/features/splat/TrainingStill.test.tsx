// level: component; area: reconstruction-splat
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import SplatViewerTab from './SplatViewerTab'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, renderWithQuery } from '../../test/api'
import { run, sceneApi, viewers } from '../../test/splatLibrary'

vi.mock('@mkkellogg/gaussian-splats-3d', async () => (await import('../../test/splatLibrary')).library)

beforeEach(() => { viewers.length = 0; useMapStore.setState({ selectedSessionId: 4 }) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedSessionId: null }) })

let training: ReturnType<typeof run>[] = []
function open() {
  sceneApi((url) => (url.startsWith('/jobs/?status=running_gsplat') ? jsonResponse(training) : undefined))
  return renderWithQuery(<SplatViewerTab />)
}
const sentence = () => screen.queryByText(/Training is using the GPU/)
const refetch = (client: ReturnType<typeof open>['client']) =>
  act(() => client.refetchQueries({ queryKey: ['jobs', 'training'] }))

it.each([
  ['this session', 4],
  ['another session', 7],
])('shows a still while %s trains on this computer, and opens on request', async (_name, session) => {
  training = [run(9, 'running_gsplat', session)]
  open()
  expect(await screen.findByText(/Training is using the GPU/)).toBeTruthy()
  const still = screen.getByRole('img', { name: 'Still of run #8' })
  expect(still.getAttribute('src')).toBe('/reconstruction/8/thumbnail')
  expect(viewers).toHaveLength(0)
  await userEvent.click(screen.getByRole('button', { name: 'Open the scene anyway' }))
  await waitFor(() => expect(viewers).toHaveLength(1))
  expect(sentence()).toBeNull()
})

it('shows only the sentence and the button without a thumbnail', async () => {
  training = [run(9, 'running_gsplat')]
  open()
  fireEvent.error(await screen.findByRole('img', { name: 'Still of run #8' }))
  expect(screen.queryByRole('img')).toBeNull()
  expect(sentence()).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Open the scene anyway' })).toBeTruthy()
})

it('opens by itself when training ends', async () => {
  training = [run(9, 'running_gsplat')]
  const { client } = open()
  await screen.findByText(/Training is using the GPU/)
  training = []
  await refetch(client)
  await waitFor(() => expect(viewers).toHaveLength(1))
  expect(sentence()).toBeNull()
})

it('leaves an open scene alone when training starts', async () => {
  training = []
  const { client } = open()
  await waitFor(() => expect(viewers).toHaveLength(1))
  training = [run(9, 'running_gsplat')]
  await refetch(client)
  expect(sentence()).toBeNull()
  expect(viewers[0]!.dispose).not.toHaveBeenCalled()
})

it('asks only for local training, so a run on a remote worker does not hold the scene', async () => {
  training = []
  open()
  await waitFor(() => expect(viewers).toHaveLength(1))
  const asked = vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter((url) => url.includes('status='))
  expect(new Set(asked)).toEqual(new Set(['/jobs/?status=running_gsplat&limit=1']))
})
