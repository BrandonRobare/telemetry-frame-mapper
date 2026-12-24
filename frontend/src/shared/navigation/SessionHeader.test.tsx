// level: component; area: frontend-shared
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SessionHeader } from './SessionHeader'
import type { ScreenId } from './screens'
import { usePipelineStatus } from '../pipeline/usePipelineStatus'
import { useMapStore } from '../stores/mapStore'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedSessionId: null }) })

function Header({ screen: current = 'overview' as ScreenId, onSelect = () => {}, onImport = () => {} }) {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  return <SessionHeader screen={current} status={usePipelineStatus(sessionId)} onSelect={onSelect} onImport={onImport} />
}

function api(jobs: unknown[]) {
  mockApi((url) => {
    if (url === '/sessions') return jsonResponse([{ id: 4, name: 'Roof' }, { id: 5, name: 'Yard' }])
    if (url === '/sessions/4') return jsonResponse({ id: 4, name: 'Roof', photo_count: 32, usable_count: 25 })
    if (url === '/jobs/') return jsonResponse(jobs)
    return jsonResponse(null)
  })
}

it('says a failed run failed and its main button links to it', async () => {
  api([{ id: 3, session_id: 4, status: 'failed' }])
  useMapStore.setState({ selectedSessionId: 4 })
  const onSelect = vi.fn()
  renderWithQuery(<Header onSelect={onSelect} />)
  const action = await screen.findByRole('button', { name: 'Check the failed run' })
  expect(screen.getByTestId('session-state').textContent).toBe('Failed · Next: Check the failed run')
  expect(screen.getByText('Drone')).toBeTruthy()
  await userEvent.click(action)
  expect(onSelect).toHaveBeenCalledWith('reconstruct')
})

it('switches session in one step and marks the open section', async () => {
  api([])
  useMapStore.setState({ selectedSessionId: 4 })
  const onSelect = vi.fn()
  renderWithQuery(<Header screen="gps-sync" onSelect={onSelect} />)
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
  renderWithQuery(<Header onImport={onImport} />)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Import frames' })).toBeTruthy())
  await userEvent.click(screen.getByRole('button', { name: 'Import frames' }))
  expect(onImport).toHaveBeenCalled()
  expect(screen.queryByText('Drone')).toBeNull()
})

it('has no main button on the screen it would open', async () => {
  api([{ id: 3, session_id: 4, status: 'failed' }])
  useMapStore.setState({ selectedSessionId: 4 })
  renderWithQuery(<Header screen="reconstruct" />)
  await waitFor(() => expect(screen.getByTestId('session-state').textContent).toBe('Failed · Next: Check the failed run'))
  expect(screen.queryByRole('button', { name: 'Check the failed run' })).toBeNull()
})

it.each([
  ['no located photo', [{ id: 1, latitude: null, longitude: null }], 'splat'],
  ['located photos', [{ id: 1, latitude: 10, longitude: 20 }], 'map'],
])('opens View on the right screen for a scene with %s', async (_name, images, expected) => {
  const fetchMock = mockApi((url) => {
    if (url === '/sessions') return jsonResponse([])
    if (url === '/sessions/4') return jsonResponse({ id: 4, name: 'Roof', photo_count: 1, usable_count: 1 })
    if (url === '/jobs/') return jsonResponse([{ id: 3, session_id: 4, status: 'complete', step: 'done' }])
    if (url.startsWith('/images?')) return jsonResponse(images)
    return jsonResponse(null)
  })
  useMapStore.setState({ selectedSessionId: 4 })
  const onSelect = vi.fn()
  renderWithQuery(<Header onSelect={onSelect} />)
  await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.startsWith('/images?'))).toBe(true))
  await waitFor(async () => {
    await userEvent.click(within(screen.getByRole('navigation', { name: 'Session' })).getByRole('button', { name: 'View' }))
    expect(onSelect).toHaveBeenLastCalledWith(expected)
  })
})
