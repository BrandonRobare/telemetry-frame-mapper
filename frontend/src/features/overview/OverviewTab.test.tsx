// level: component; area: platform-ops
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import OverviewTab from './OverviewTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { SESSION_CASES, sessionApi } from '../../test/sessionStates'
import { listed } from '../../test/sessions'
import { useMapStore } from '../../shared/stores/mapStore'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useMapStore.setState({ selectedProjectId: null, selectedSessionId: null, requestedTab: null })
})

const photo = (id: number, over = {}) =>
  ({ id, session_id: 4, filename: `DJI_${id}.JPG`, usable: true, flag: 'good', timestamp: `2026-10-14T10:00:${10 + id}`, ...over })

/** The session of a case from the shared table, with some answers of its own. */
function show(name: string, answers: Record<string, unknown> = {}, onImport?: () => void) {
  const testCase = SESSION_CASES.find((c) => c.name === name)!
  const api = sessionApi(testCase)
  const fetchMock = mockApi((url) => (url in answers ? jsonResponse(answers[url]) : api(url)))
  useMapStore.setState({ selectedSessionId: testCase.inputs.session === null ? null : 4 })
  const { container } = renderWithQuery(<OverviewTab onImport={onImport} />)
  return { fetchMock, pictures: () => [...container.querySelectorAll('img')].map((img) => img.getAttribute('src')) }
}

const requested = () => useMapStore.getState().requestedTab
const step = (name: string) => screen.findByRole('button', { name: new RegExp(`^${name} `) })

it('introduces the app and offers the import while there is no session', async () => {
  const onImport = vi.fn()
  show('no session', {}, onImport)
  expect(screen.getByRole('heading', { level: 1, name: 'Telemetry Frame Mapper' })).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Import' }))
  expect(onImport).toHaveBeenCalledTimes(1)
})

it('does not introduce the app again in an empty project', () => {
  useMapStore.setState({ selectedProjectId: 2 })
  show('no session')
  expect(screen.getByRole('heading', { level: 1, name: 'No session here yet' })).toBeTruthy()
  expect(screen.queryByText('Telemetry Frame Mapper')).toBeNull()
})

it('fills the left side with the scene, which opens it', async () => {
  const run = { id: 3, session_id: 4, status: 'complete', step: 'done', preset: 'quick', picture: '/reconstruction/3/thumbnail' }
  const { pictures } = show('complete, nothing exported', {
    '/jobs/?session_id=4&limit=200': [run],
    '/images?session_id=4': [photo(1), photo(2)],
    '/reconstruction/3/status': { frames_registered: 24, frames_used: 25 },
  })
  await waitFor(() => expect(pictures()).toEqual(['/reconstruction/3/thumbnail', '/images/1/thumb', '/images/2/thumb']))
  expect((await screen.findByText('Run 3, quick.')).parentElement!.textContent).toBe('Run 3, quick. 24 of 25 photos placed.')
  await userEvent.click(screen.getByRole('button', { name: 'Open the 3D scene' }))
  expect(requested()).toBe('splat')
})

it('shows the first usable photo, from its original file, while there is no scene', async () => {
  const { pictures } = show('ready to run', {
    '/images?session_id=4': [photo(1, { usable: false }), photo(3), photo(2)],
  })
  await waitFor(() => expect(pictures()[0]).toBe('/images/2/file'))
  expect(screen.getByText('No scene yet.').parentElement!.textContent).toBe('No scene yet. This is one of the photos.')
  await userEvent.click(screen.getByRole('button', { name: 'Open the photos' }))
  expect(requested()).toBe('review')
})

it('does not say that there is no scene when the runs cannot be read', async () => {
  const testCase = SESSION_CASES.find((c) => c.name === 'ready to run')!
  const api = sessionApi(testCase)
  mockApi((url) => {
    if (url.startsWith('/jobs/?')) return jsonResponse({ detail: 'no' }, 404)
    return url === '/images?session_id=4' ? jsonResponse([photo(1)]) : api(url)
  })
  useMapStore.setState({ selectedSessionId: 4 })
  const { container } = renderWithQuery(<OverviewTab />)
  await waitFor(() => expect(container.querySelectorAll('.fm-strip img')).toHaveLength(1))
  await screen.findByRole('alert')
  expect(screen.queryByText('No scene yet.')).toBeNull()
  expect(container.querySelector('.fm-hero img')).toBeNull()
})

it('shows seven photos from the whole flight, and all of them in Frames', async () => {
  const photos = Array.from({ length: 61 }, (_, i) => photo(i + 1, { usable: i !== 60 }))
  const { pictures } = show('ready to run', { '/images?session_id=4': photos })
  await waitFor(() => expect(pictures().slice(1).map((src) => Number(src!.split('/')[2]))).toEqual([1, 11, 21, 31, 40, 50, 60]))
  await userEvent.click(screen.getByRole('button', { name: 'All 61 photos' }))
  expect(requested()).toBe('review')
})

it('offers the import for a session without photos', async () => {
  const onImport = vi.fn()
  show('no frames', {}, onImport)
  expect(await screen.findByRole('heading', { name: 'No photos yet' })).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Import' }))
  expect(onImport).toHaveBeenCalledTimes(1)
})

it('follows an import, and shows its photos once it ends', async () => {
  const progress = { status: 'running', processed: 12, total: 75 }
  const session = { id: 4, name: 'Roof', photo_count: 0, usable_count: 0 }
  const photos: unknown[] = [photo(2)]
  const { fetchMock, pictures } = show('importing', { '/sessions/4': session, '/sessions/4/progress': progress, '/images?session_id=4': photos })
  expect(await screen.findByText('12 of 75 so far. You can leave this page.')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Import' })).toBeNull()
  // Those that are in already would not keep up with the count.
  expect(pictures()).toEqual([])

  progress.status = 'done'
  Object.assign(session, { photo_count: 2, usable_count: 2 })
  photos.push(photo(1))
  await waitFor(() => expect(pictures()[0]).toBe('/images/1/file'), { timeout: 4000 })
  // Once, however many parts of the page follow the import.
  expect(fetchMock.mock.calls.filter(([url]) => url === '/sessions/4')).toHaveLength(2)
}, 10_000)

it('opens the screen of every step, and the import window for the first', async () => {
  const onImport = vi.fn()
  show('ready to run', {}, onImport)
  await userEvent.click(await step('Import'))
  expect(onImport).toHaveBeenCalledTimes(1)
  expect(requested()).toBeNull()
  for (const [name, tab] of [['Review', 'review'], ['Align', 'reconstruct'], ['View', 'splat'], ['Export', 'export']] as const) {
    await userEvent.click(await step(name))
    expect(requested()).toBe(tab)
  }
})

it('gives the cause of a failed run, which is the last line of its output', async () => {
  const run = { id: 9, session_id: 4, status: 'failed', preset: 'quick', error_msg: 'matching block 1\nmatching block 2\nno good initial pair\n' }
  show('failed', { '/jobs/?session_id=4&limit=200': [run] })
  await waitFor(async () => expect((await step('Align')).textContent).toBe('Align Run 9 failed no good initial pair'))
})

it('says when the photos were taken and imported', async () => {
  show('ready to run', {
    '/sessions': [listed(4, 'Roof', { taken_at: '2026-10-14T10:02:00' })],
    '/sessions/4': { id: 4, name: 'Roof', photo_count: 32, usable_count: 25, imported_at: '2026-12-26T09:00:00' },
  })
  expect(await screen.findByRole('heading', { level: 1, name: 'Roof' })).toBeTruthy()
  expect(await screen.findByText('Drone. Photos taken Oct 14, 2026, imported Dec 26, 2026.')).toBeTruthy()
})

it('counts what is in the log, and leads there and to Compare', async () => {
  show('ready to run', { '/sessions/4/flight-entries': [{ id: 1 }, { id: 2 }], '/sessions/4/defects': [{ id: 1 }] })
  const log = await screen.findByRole('region', { name: 'Log' })
  expect(await within(log).findByText('2 batteries, 1 defect.')).toBeTruthy()
  await userEvent.click(within(log).getByRole('button', { name: 'Open the log' }))
  expect(requested()).toBe('session-log')
  await userEvent.click(screen.getByRole('button', { name: 'Compare with another session' }))
  expect(requested()).toBe('compare')
})

it('says so when the log is empty', async () => {
  show('ready to run', { '/sessions/4/flight-entries': [], '/sessions/4/defects': [] })
  expect(await screen.findByText('No batteries or defects noted.')).toBeTruthy()
})

it('shows of a drive what a drive has', async () => {
  const { fetchMock } = show('ready to run', {
    '/sessions': [listed(4, 'Saturday drive', { source: 'tesla', taken_at: '2026-12-05T16:00:00' })],
    '/sessions/4': { id: 4, name: 'Saturday drive', source: 'tesla', photo_count: 0, usable_count: 0, imported_at: null },
    '/sessions/4/tesla/capture?offset=0&limit=50': { inspection_state: 'not_inspected', manifest_state: 'none', groups: [], offset: 0, total_groups: 0, complete_groups: 0 },
    '/sessions/4/tesla/scenes': { scenes: [] },
  })
  expect(await screen.findByText('Tesla Dashcam. Recorded Dec 5, 2026.')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Open the clips' }))
  expect(requested()).toBe('review')
  expect(screen.queryByText('No photos yet')).toBeNull()
  expect(screen.queryByRole('region', { name: 'Photo check' })).toBeNull()
  const asked = fetchMock.mock.calls.map(([url]) => url)
  expect(asked.filter((url) => /images|defects|flight-entries/.test(url))).toEqual([])
})
