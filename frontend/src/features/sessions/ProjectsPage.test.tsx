// level: component; area: ingest-import
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import ProjectsPage from './ProjectsPage'
import { useSelection } from '../../shared/navigation/useSelection'
import { type ProjectScope, useMapStore } from '../../shared/stores/mapStore'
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
    if (url === '/projects/1/sessions' || url === '/sessions') return jsonResponse(sessions)
    if (url.startsWith('/sessions/search')) return jsonResponse([{ id: 9, name: 'Dam', project_id: 2, matches: [] }])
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
  api()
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
  expect(screen.getByRole('combobox', { name: 'Assign selected sessions to project' })).toBeTruthy()
})

function SelectingPage() {
  useSelection()
  return <ProjectsPage onImport={() => {}} />
}

/** Projects 1 (Bridge, Quarry) and 2 (empty), where a bulk request really moves or deletes. */
function bulkApi() {
  let all = SESSIONS
  const seen: ProjectScope[] = []
  const stop = useMapStore.subscribe((s) => { seen.push(s.selectedProjectId) })
  mockApi((url, init) => {
    if (url === '/projects') return jsonResponse([{ id: 1, name: 'North' }, { id: 2, name: 'South' }])
    if (url === '/sessions/bulk') {
      const body = JSON.parse(String(init.body)) as { operation: string; session_ids: number[]; project_id?: number }
      all = body.operation === 'delete'
        ? all.filter((s) => !body.session_ids.includes(s.id))
        : all.map((s) => (body.session_ids.includes(s.id) ? { ...s, project_id: body.project_id! } : s))
      return jsonResponse({ operation: body.operation, outcomes: body.session_ids.map((id) => ({ session_id: id, ok: true })) })
    }
    const project = /^\/projects\/(\d)\/sessions$/.exec(url)
    if (project) return jsonResponse(all.filter((s) => s.project_id === Number(project[1])))
    const one = all.find((s) => url === `/sessions/${s.id}`)
    return one ? jsonResponse(one) : jsonResponse({ detail: 'Session not found' }, 404)
  })
  return { seen, stop }
}

async function pickBridge() {
  useMapStore.setState({ selectedProjectId: 1, selectedSessionId: 4 })
  renderWithQuery(<SelectingPage />)
  await userEvent.click(await screen.findByText('Bulk'))
  await userEvent.click(screen.getByRole('checkbox', { name: 'Bridge · North' }))
}

it('stays in the project when the selected session is moved to another one', async () => {
  const { seen, stop } = bulkApi()
  await pickBridge()
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Assign selected sessions to project' }), '2')
  await userEvent.click(screen.getByRole('button', { name: 'Assign' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: /^Bridge/ })).toBeNull())
  await waitFor(() => expect(useMapStore.getState().selectedSessionId).toBe(3))
  stop()
  expect(new Set(seen)).toEqual(new Set([1]))
})

it('keeps the selection when the session is assigned to the project it is in', async () => {
  const { stop } = bulkApi()
  useMapStore.setState({ selectedProjectId: 1, selectedSessionId: 3 })
  renderWithQuery(<SelectingPage />)
  await userEvent.click(await screen.findByText('Bulk'))
  await userEvent.click(screen.getByRole('checkbox', { name: 'Quarry · North' }))
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Assign selected sessions to project' }), '1')
  await userEvent.click(screen.getByRole('button', { name: 'Assign' }))
  await screen.findByText('1 completed')
  stop()
  expect(useMapStore.getState()).toMatchObject({ selectedProjectId: 1, selectedSessionId: 3 })
})

it('picks another session after the selected one is deleted', async () => {
  const { stop } = bulkApi()
  const picked: (number | null)[] = []
  const stopPicked = useMapStore.subscribe((s) => { picked.push(s.selectedSessionId) })
  await pickBridge()
  await userEvent.type(screen.getByRole('textbox', { name: 'Confirm bulk delete' }), 'DELETE')
  picked.length = 0
  await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
  await userEvent.click(screen.getByRole('button', { name: 'Delete sessions' }))
  await waitFor(() => expect(useMapStore.getState().selectedSessionId).toBe(3))
  stop()
  stopPicked()
  expect(picked).not.toContain(4)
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
  await userEvent.click(await screen.findByRole('button', { name: 'Import a session →' }))
  expect(onImport).toHaveBeenCalled()
})

it('links an empty first project to earlier imports and keeps All projects selected', async () => {
  const flight = { ...session(8, 'First flight', []), project_id: null }
  const project = { id: 1, name: 'North' }
  let created = false
  mockApi((url, init) => {
    if (url === '/projects/' && init.method === 'POST') {
      created = true
      return jsonResponse(project)
    }
    if (url === '/projects') return jsonResponse(created ? [project] : [])
    if (url === '/sessions') return jsonResponse([flight])
    if (url === '/projects/1/sessions') return jsonResponse([])
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<SelectingPage />)
  await screen.findByRole('button', { name: /First flight.*No project/ })
  await userEvent.selectOptions(screen.getByTitle('Select project'), '__new__')
  await userEvent.type(screen.getByLabelText('New project name'), 'North{Enter}')
  const link = await screen.findByRole('button', { name: /1 session without a project/ })
  const picker = screen.getByTitle('Select project') as HTMLSelectElement
  expect(picker.value).toBe('1')
  await userEvent.click(link)
  expect(picker.value).toBe('none')
  expect((screen.getByLabelText('Delete selected project') as HTMLButtonElement).disabled).toBe(true)
  await screen.findByRole('button', { name: /First flight.*No project/ })
  await userEvent.selectOptions(picker, 'all')
  await waitFor(() => expect(useMapStore.getState().selectedSessionId).toBe(8))
  expect(picker.value).toBe('all')
})

/** No project holds the given flights; project 1 holds Bridge and Quarry. */
async function bulkOnUnassigned(...ids: number[]) {
  let all = [...ids.map((id) => ({ ...session(id, `Flight ${id}`, []), project_id: null as number | null })), ...SESSIONS]
  mockApi((url, init) => {
    if (url === '/projects') return jsonResponse([{ id: 1, name: 'North' }])
    if (url === '/sessions') return jsonResponse(all)
    if (url === '/projects/1/sessions') return jsonResponse(all.filter((s) => s.project_id === 1))
    if (url === '/sessions/bulk') {
      const body = JSON.parse(String(init.body)) as { operation: string; session_ids: number[] }
      all = body.operation === 'delete'
        ? all.filter((s) => !body.session_ids.includes(s.id))
        : all.map((s) => (body.session_ids.includes(s.id) ? { ...s, project_id: 1 } : s))
      return jsonResponse({ operation: body.operation, outcomes: body.session_ids.map((id) => ({ session_id: id, ok: true })) })
    }
    const one = all.find((s) => url === `/sessions/${s.id}`)
    return one ? jsonResponse(one) : jsonResponse({ detail: 'Session not found' }, 404)
  })
  useMapStore.setState({ selectedProjectId: 'none', selectedSessionId: 8 })
  renderWithQuery(<SelectingPage />)
  await userEvent.click(await screen.findByText('Bulk'))
  await userEvent.click(screen.getByRole('checkbox', { name: 'Flight 8 · No project' }))
}

async function assignToNorth() {
  await userEvent.selectOptions(screen.getByLabelText('Assign selected sessions to project'), '1')
  await userEvent.click(screen.getByRole('button', { name: 'Assign' }))
}

it('follows the last unassigned session into its project', async () => {
  await bulkOnUnassigned(8)
  await assignToNorth()
  await screen.findByRole('button', { name: /^Flight 8.*North/ })
  expect(useMapStore.getState()).toMatchObject({ selectedProjectId: 1, selectedSessionId: 8 })
  await userEvent.selectOptions(screen.getByTitle('Select project'), 'all')
  await screen.findByRole('button', { name: /^Flight 8.*North/ })
  expect(screen.getByRole('button', { name: /^Bridge.*North/ })).toBeTruthy()
})

it('stays in No project while it still has sessions', async () => {
  await bulkOnUnassigned(8, 7)
  await assignToNorth()
  await waitFor(() => expect(useMapStore.getState().selectedSessionId).toBe(7))
  expect(useMapStore.getState().selectedProjectId).toBe('none')
  expect(screen.queryByRole('button', { name: /^Flight 8/ })).toBeNull()
})

it('returns to a project after the last unassigned session is deleted', async () => {
  await bulkOnUnassigned(8)
  await userEvent.type(screen.getByRole('textbox', { name: 'Confirm bulk delete' }), 'DELETE')
  await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
  await userEvent.click(screen.getByRole('button', { name: 'Delete sessions' }))
  await waitFor(() => expect(useMapStore.getState()).toMatchObject({ selectedProjectId: 1, selectedSessionId: 4 }))
})
