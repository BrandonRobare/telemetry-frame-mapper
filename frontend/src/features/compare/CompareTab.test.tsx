// level: component; area: coverage-planning
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import CompareTab from './CompareTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../../shared/stores/mapStore'
import { useToast } from '../../shared/hooks/useToast'

// Leaflet requires layout and tiles; the tab still uses its real queries and selectors.
vi.mock('./CompareMapPane', () => ({ default: () => <div>Map context</div> }))
const jobs = [{ id: 11, session_id: 1, status: 'complete', preset: 'quick', frames_used: 10 }, { id: 22, session_id: 2, status: 'complete', preset: 'full', frames_used: 20 }]

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedProjectId: null, selectedSessionId: null }); useToast.setState({ toasts: [] }) })

it('renders an empty state when there are fewer than two completed reconstructions', async () => {
  mockApi(() => jsonResponse([]))
  renderWithQuery(<CompareTab />)
  expect(await screen.findByText('At least two completed reconstructions are required.')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Compare' })).toBeNull()
})

function comparisonApi(status = 200) {
  return mockApi((url, init) => {
    if (url === '/sessions/') return jsonResponse([{ id: 1, name: 'Before' }, { id: 2, name: 'After' }])
    if (url === '/jobs/') return jsonResponse(jobs)
    if (url === '/comparisons' && init?.method === 'POST') return jsonResponse(status === 200 ? { id: 7, status: 'complete' } : { detail: 'Cannot compare unreferenced reconstructions' }, status)
    if (url === '/comparisons') return jsonResponse([])
    if (url === '/comparisons/7') return jsonResponse({ id: 7, status: 'complete' })
    if (url === '/comparisons/7/diff') return jsonResponse({ new: [], removed: [], summary: { new_count: 3, removed_count: 2 } })
    throw new Error(`Unexpected request: ${url}`)
  })
}

it('loads reconstructions, creates the selected comparison, and renders its diff download', async () => {
  const fetchMock = comparisonApi()
  renderWithQuery(<CompareTab />)
  await userEvent.selectOptions(await screen.findByLabelText('Baseline'), '22')
  await userEvent.selectOptions(screen.getByLabelText('Updated'), '11')
  await userEvent.click(screen.getByRole('button', { name: 'Compare' }))
  expect(await screen.findByText('Possible change: 3 new · 2 removed')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Export GeoJSON' }).getAttribute('href')).toBe('/comparisons/7/diff.geojson')
  const request = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')
  expect(JSON.parse(String(request?.[1]?.body))).toEqual({ session_a_id: 2, session_b_id: 1, reconstruction_a_id: 22, reconstruction_b_id: 11 })
})

it('starts with two different runs and explains why the same run cannot be compared', async () => {
  comparisonApi()
  renderWithQuery(<CompareTab />)
  const baseline = await screen.findByLabelText<HTMLSelectElement>('Baseline')
  const updated = screen.getByLabelText<HTMLSelectElement>('Updated')
  await waitFor(() => expect([baseline.value, updated.value]).toEqual(['11', '22']))
  const compare = screen.getByRole<HTMLButtonElement>('button', { name: 'Compare' })
  expect(compare.disabled).toBe(false)
  await userEvent.selectOptions(updated, '11')
  expect(compare.disabled).toBe(true)
  expect(screen.getByText('Choose two different reconstructions to compare.')).toBeTruthy()
})

it('reports a rejected comparison and leaves the action available for retry', async () => {
  comparisonApi(422)
  renderWithQuery(<CompareTab />)
  await userEvent.selectOptions(await screen.findByLabelText('Updated'), '22')
  await userEvent.click(screen.getByRole('button', { name: 'Compare' }))
  await waitFor(() => expect(useToast.getState().toasts.some((toast) => toast.message === 'Cannot compare unreferenced reconstructions')).toBe(true))
  expect(screen.queryByRole('link', { name: 'Export GeoJSON' })).toBeNull()
  expect((screen.getByRole('button', { name: 'Compare' }) as HTMLButtonElement).disabled).toBe(false)
})

const savedRow = (id: number, status: string) => ({ id, status, session_a_id: 1, session_b_id: 2, reconstruction_a_id: 11, reconstruction_b_id: 22 })

it('lists saved comparisons and deletes one only after confirmation', async () => {
  let saved = [savedRow(8, 'running'), savedRow(7, 'complete')]
  const fetchMock = mockApi((url, init) => {
    if (url === '/sessions/') return jsonResponse([{ id: 1, name: 'Before' }, { id: 2, name: 'After' }])
    if (url === '/jobs/') return jsonResponse(jobs)
    if (url === '/comparisons') return jsonResponse(saved)
    if (url === '/comparisons/7' && init?.method === 'DELETE') {
      saved = saved.filter((row) => row.id !== 7)
      return jsonResponse({ ok: true })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')
  renderWithQuery(<CompareTab />)

  const running = await screen.findByRole('button', { name: 'Delete comparison 8' })
  expect((running as HTMLButtonElement).disabled).toBe(true)

  await userEvent.click(screen.getByRole('button', { name: 'Delete comparison 7' }))
  expect(screen.getByRole('alertdialog')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(deletes()).toHaveLength(0)

  await userEvent.click(screen.getByRole('button', { name: 'Delete comparison 7' }))
  await userEvent.click(screen.getByRole('button', { name: 'Delete comparison' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete comparison 7' })).toBeNull())
  expect(deletes().map(([url]) => url)).toEqual(['/comparisons/7'])
  expect(screen.getByRole('button', { name: 'Delete comparison 8' })).toBeTruthy()
})

it('polls a running comparison until it ends, then shows why it failed', async () => {
  let polls = 0
  mockApi((url, init) => {
    if (url === '/sessions/') return jsonResponse([{ id: 1, name: 'Before' }, { id: 2, name: 'After' }])
    if (url === '/jobs/') return jsonResponse(jobs)
    if (url === '/comparisons' && init?.method === 'POST') return jsonResponse({ id: 7, status: 'pending' })
    if (url === '/comparisons') return jsonResponse([])
    if (url === '/comparisons/7') {
      polls += 1
      return jsonResponse(polls === 1 ? { id: 7, status: 'running' } : { id: 7, status: 'failed', error_msg: 'No shared area' })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<CompareTab />)
  await userEvent.selectOptions(await screen.findByLabelText('Updated'), '22')
  await userEvent.click(screen.getByRole('button', { name: 'Compare' }))
  expect(await screen.findByText('Comparison #7: running')).toBeTruthy()
  expect(await screen.findByText('Comparison #7: failed · No shared area', {}, { timeout: 4000 })).toBeTruthy()
})

it('draws the diff in theme colours, with added and removed cells shaped differently', async () => {
  const cell = (type: string, x: number) => ({ type, x, y: 0, z: 0 })
  mockApi((url, init) => {
    if (url === '/sessions/' ) return jsonResponse([])
    if (url === '/jobs/') return jsonResponse(jobs)
    if (url === '/comparisons' && init?.method === 'POST') return jsonResponse({ id: 7, status: 'complete' })
    if (url === '/comparisons') return jsonResponse([])
    if (url === '/comparisons/7') return jsonResponse({ id: 7, status: 'complete' })
    return jsonResponse({ new: [cell('new', 0)], removed: [cell('removed', 1)], summary: { new_count: 1, removed_count: 1 } })
  })
  const { container } = renderWithQuery(<CompareTab />)
  const compare = screen.getByRole.bind(screen, 'button', { name: 'Compare' })
  await waitFor(() => expect((compare() as HTMLButtonElement).disabled).toBe(false))
  await userEvent.click(compare())
  await screen.findByText('Possible change: 1 new · 1 removed')
  await waitFor(() => expect(container.querySelector('[data-cell="removed"]')).toBeTruthy())

  const shape = (type: string) => container.querySelector(`[data-cell="${type}"]`)!.innerHTML.match(/^<(\w+)/)![1]
  expect(shape('new')).not.toBe(shape('removed'))
  expect(container.innerHTML).not.toMatch(/(fill|stroke)="#/)
})

it('opens an older saved comparison with the warning and says its source is not known', async () => {
  mockApi((url) => {
    if (url === '/sessions/') return jsonResponse([])
    if (url === '/jobs/') return jsonResponse(jobs)
    if (url === '/comparisons') return jsonResponse([savedRow(9, 'failed'), savedRow(7, 'complete')])
    if (url === '/comparisons/7') return jsonResponse(savedRow(7, 'complete'))
    return jsonResponse({
      warning: 'Treat every difference as a possible change.', captured_a: '2026-06-01', captured_b: null,
      point_source: null, new: [], removed: [], summary: { new_count: 0, removed_count: 0 },
    })
  })
  renderWithQuery(<CompareTab />)
  await userEvent.click(await screen.findByRole('button', { name: 'Open comparison 7' }))
  expect(await screen.findByText('Treat every difference as a possible change.')).toBeTruthy()
  expect(screen.getByText('Comparison #7 · Captured 2026-06-01 → on an unknown date · source not recorded')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Open comparison 9' })).toBeNull()
})

it('adds a third and fourth run and opens one of them in the scene', async () => {
  const more = [33, 44].map((id) => ({ ...jobs[0]!, id }))
  mockApi((url) => {
    if (url === '/sessions/') return jsonResponse([{ id: 1, name: 'Before' }, { id: 2, name: 'After' }])
    if (url === '/jobs/') return jsonResponse([...jobs, ...more])
    if (url === '/comparisons') return jsonResponse([])
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<CompareTab />)
  await userEvent.selectOptions(await screen.findByLabelText('Third view (optional)'), '33')
  await userEvent.selectOptions(screen.getByLabelText('Fourth view (optional)'), '44')
  const open = screen.getAllByRole('button', { name: 'Open synced 3D view' })
  expect(open).toHaveLength(4)
  await userEvent.click(open[2]!)
  expect(useMapStore.getState()).toMatchObject({ requestedTab: 'splat', targetReconstructionId: 33 })
})
