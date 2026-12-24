// level: component; area: ingest-import
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import ProjectsPage from './ProjectsPage'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useMapStore.setState({ selectedProjectId: null, selectedSessionId: null, requestedTab: null })
})

const session = (id: number, name: string, tags: string[]) => ({
  id, name, tags, project_id: 1, folder_path: null, notes: null,
  imported_at: '2026-09-01T10:00:00+00:00', photo_count: 4, usable_count: 3,
})
const SESSIONS = [session(4, 'Bridge', ['roof']), session(3, 'Quarry', [])]

function api(sessions = SESSIONS) {
  return mockApi((url) => {
    if (url === '/projects') return jsonResponse([{ id: 1, name: 'North' }])
    if (url === '/projects/1/sessions') return jsonResponse(sessions)
    if (url.startsWith('/sessions/search')) return jsonResponse([{ id: 9, name: 'Dam', project_id: 2, matches: [] }])
    if (url === '/sessions/bulk') return jsonResponse({ operation: 'assign_project', outcomes: [{ session_id: 4, ok: true }] })
    throw new Error(`Unexpected request: ${url}`)
  })
}

function show(onImport = () => {}) {
  useMapStore.setState({ selectedProjectId: 1, selectedSessionId: 4 })
  return renderWithQuery(<ProjectsPage onImport={onImport} />)
}

it('lists the sessions of the project and opens one on its Overview', async () => {
  api()
  show()
  const bridge = await screen.findByRole('button', { name: /^Bridge/ })
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Projects')
  expect(bridge.getAttribute('aria-current')).toBe('true')

  await userEvent.click(screen.getByRole('button', { name: /^Quarry/ }))
  expect(useMapStore.getState()).toMatchObject({ selectedSessionId: 3, requestedTab: 'overview' })
})

it('narrows the list by tag without changing the selection', async () => {
  api([session(3, 'Quarry', []), session(4, 'Bridge', ['roof'])])
  useMapStore.setState({ selectedProjectId: 1, selectedSessionId: 3 })
  renderWithQuery(<ProjectsPage onImport={() => {}} />)
  await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Filter sessions by tag' }), 'roof')

  expect(screen.queryByRole('button', { name: /^Quarry/ })).toBeNull()
  expect(screen.getByRole('button', { name: /^Bridge/ })).toBeTruthy()
  expect(useMapStore.getState().selectedSessionId).toBe(3)
})

it('keeps search, project delete, new project and bulk operations', async () => {
  const fetchMock = api()
  show()
  await userEvent.type(screen.getByRole('textbox', { name: 'Search all sessions' }), 'dam')
  await userEvent.click(await screen.findByRole('option', { name: /Dam/ }))
  expect(useMapStore.getState()).toMatchObject({ selectedProjectId: 2, selectedSessionId: 9, requestedTab: 'overview' })

  cleanup()
  show()
  expect(await screen.findByRole('button', { name: 'Delete selected project' })).toBeTruthy()
  expect(screen.getByRole('option', { name: '+ New project…' })).toBeTruthy()
  await userEvent.click(screen.getByText('Bulk'))
  expect(screen.getByRole('textbox', { name: 'Confirm bulk delete' })).toBeTruthy()
  await userEvent.click(screen.getByRole('checkbox', { name: 'Bridge' }))
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Assign selected sessions to project' }), '1')
  await userEvent.click(screen.getByRole('button', { name: 'Assign' }))
  // The moved session no longer belongs to this view, so the selection is picked again.
  await waitFor(() => expect(useMapStore.getState().selectedSessionId).toBeNull())
  expect(fetchMock.mock.calls.map(([url]) => url)).toContain('/sessions/bulk')
})

it('asks for the list again each time it opens, so frame counts are current', async () => {
  const fetchMock = api()
  const { rerender, client } = show()
  await screen.findByRole('button', { name: /^Bridge/ })
  const asked = () => fetchMock.mock.calls.filter(([url]) => url === '/projects/1/sessions').length
  const before = asked()
  rerender(<QueryClientProvider client={client}><ProjectsPage key="again" onImport={() => {}} /></QueryClientProvider>)
  await waitFor(() => expect(asked()).toBe(before + 1))
})

it('offers to import when the project has no sessions', async () => {
  api([])
  const onImport = vi.fn()
  show(onImport)
  await userEvent.click(await screen.findByRole('button', { name: 'Import your first session →' }))
  expect(onImport).toHaveBeenCalled()
})
