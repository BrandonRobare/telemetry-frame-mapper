// level: component; area: frontend-shared
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TopBar } from './TopBar'
import type { ScreenId } from './screens'
import { usePipelineStatus } from '../pipeline/usePipelineStatus'
import { useMapStore } from '../stores/mapStore'
import { asksForRuns, jsonResponse, mockApi, renderWithQuery } from '../../test/api'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedSessionId: null }) })

function Bar({ screen: current = 'overview' as ScreenId, onSelect = () => {}, onImport = () => {} }) {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  return <TopBar screen={current} status={usePipelineStatus(sessionId)} onSelect={onSelect} onImport={onImport} />
}

function api(jobs: unknown[]) {
  mockApi((url) => {
    if (url === '/sessions') return jsonResponse([{ id: 4, name: 'Roof' }, { id: 5, name: 'Yard' }])
    if (url === '/sessions/4') return jsonResponse({ id: 4, name: 'Roof', photo_count: 32, usable_count: 25 })
    if (asksForRuns(url)) return jsonResponse(jobs)
    return jsonResponse(null)
  })
}

it('says a failed run failed and its main button links to it', async () => {
  api([{ id: 3, session_id: 4, status: 'failed' }])
  useMapStore.setState({ selectedSessionId: 4 })
  const onSelect = vi.fn()
  renderWithQuery(<Bar onSelect={onSelect} />)
  const action = await screen.findByRole('button', { name: 'Check the failed run' })
  expect(screen.getByTestId('session-condition').textContent).toBe('Last run failed')
  expect(screen.getByRole('combobox', { name: 'Session', description: 'Last run failed' })).toBeTruthy()
  await userEvent.click(action)
  expect(onSelect).toHaveBeenCalledWith('reconstruct')
})

it('switches session in one step and marks the open section', async () => {
  api([])
  useMapStore.setState({ selectedSessionId: 4 })
  const onSelect = vi.fn()
  renderWithQuery(<Bar screen="gps-sync" onSelect={onSelect} />)
  const sections = screen.getByRole('navigation', { name: 'Session' })
  expect(within(sections).getAllByRole('button').map((b) => b.textContent))
    .toEqual(['Overview', 'Frames', 'Reconstruct', 'View', 'Export'])
  expect(within(sections).getByRole('button', { name: 'Frames' }).getAttribute('aria-current')).toBe('page')
  await userEvent.click(within(sections).getByRole('button', { name: 'View' }))
  expect(onSelect).toHaveBeenCalledWith('map')

  await screen.findByRole('option', { name: 'Yard' })
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Session' }), '5')
  expect(useMapStore.getState().selectedSessionId).toBe(5)
})

it('offers the import when no session is selected', async () => {
  api([])
  const onImport = vi.fn()
  renderWithQuery(<Bar onImport={onImport} />)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Import photos' })).toBeTruthy())
  await userEvent.click(screen.getByRole('button', { name: 'Import photos' }))
  expect(onImport).toHaveBeenCalled()
})

it('opens the import window for a session without photos, and leads to Overview while they come in', async () => {
  let progress = { status: 'unknown', processed: 0, total: 0 }
  mockApi((url) => jsonResponse(
    url === '/sessions/4' ? { id: 4, name: 'Roof', photo_count: 0, usable_count: 0 }
      : url === '/sessions/4/progress' ? progress
        : url === '/sessions' || asksForRuns(url) ? [] : null))
  useMapStore.setState({ selectedSessionId: 4 })
  const onImport = vi.fn()
  const onSelect = vi.fn()
  const { client } = renderWithQuery(<Bar screen="review" onImport={onImport} onSelect={onSelect} />)
  await userEvent.click(await screen.findByRole('button', { name: 'Import photos' }))
  expect(onImport).toHaveBeenCalledTimes(1)

  progress = { status: 'running', processed: 12, total: 75 }
  await client.invalidateQueries({ queryKey: ['session-progress', 4] })
  await userEvent.click(await screen.findByRole('button', { name: 'Watch the import' }))
  expect(onSelect).toHaveBeenCalledExactlyOnceWith('overview')
  expect(onImport).toHaveBeenCalledTimes(1)
})

it.each([
  ['map', 'primary'], ['reconstruct', 'primary'], ['export', 'primary'], ['plan', 'ghost'],
] as const)('has the import on %s as a %s button when no session is selected', async (current, variant) => {
  api([])
  renderWithQuery(<Bar screen={current} />)
  expect((await screen.findByRole('button', { name: 'Import photos' })).getAttribute('data-variant')).toBe(variant)
})

it.each([
  ['overview', 'primary'], ['review', 'primary'], ['session-log', 'primary'], ['jobs', 'primary'], ['projects', 'primary'],
  ['export', 'ghost'], ['plan', 'ghost'], ['settings', 'ghost'], ['compare', 'ghost'],
] as const)('has the next step on %s as a %s button', async (current, variant) => {
  api([{ id: 3, session_id: 4, status: 'failed' }])
  useMapStore.setState({ selectedSessionId: 4 })
  renderWithQuery(<Bar screen={current} />)
  const next = await screen.findByRole('button', { name: 'Check the failed run' })
  expect(next.getAttribute('data-variant')).toBe(variant)
})

it('names a session that the list does not hold', async () => {
  api([])
  useMapStore.setState({ selectedSessionId: 4 })
  mockApi((url) => jsonResponse(url === '/sessions' ? [{ id: 5, name: 'Yard' }] : url === '/sessions/4' ? { id: 4, name: 'Roof', photo_count: 1, usable_count: 1 } : asksForRuns(url) ? [] : null))
  renderWithQuery(<Bar />)
  await screen.findByRole('option', { name: 'Roof' })
  expect((screen.getByRole('combobox', { name: 'Session' }) as HTMLSelectElement).value).toBe('4')
})

it('has no main button on the screen it would open', async () => {
  api([{ id: 3, session_id: 4, status: 'failed' }])
  useMapStore.setState({ selectedSessionId: 4 })
  renderWithQuery(<Bar screen="reconstruct" />)
  await waitFor(() => expect(screen.getByTestId('session-condition').textContent).toBe('Last run failed'))
  expect(screen.queryByRole('button', { name: 'Check the failed run' })).toBeNull()
})

it.each([
  ['a finished scene', [{ id: 3, session_id: 4, status: 'complete', step: 'done' }], 'splat'],
  ['no scene', [{ id: 3, session_id: 4, status: 'failed' }], 'map'],
])('opens View on the right panel for a session with %s', async (_name, jobs, expected) => {
  api(jobs)
  useMapStore.setState({ selectedSessionId: 4 })
  const onSelect = vi.fn()
  renderWithQuery(<Bar onSelect={onSelect} />)
  await waitFor(() => expect(screen.getByTestId('session-condition').textContent).not.toBe('Loading…'))
  await userEvent.click(within(screen.getByRole('navigation', { name: 'Session' })).getByRole('button', { name: 'View' }))
  expect(onSelect).toHaveBeenLastCalledWith(expected)
})
