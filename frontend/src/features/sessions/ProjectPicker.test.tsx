// level: component; area: ingest-import
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ProjectPicker from './ProjectPicker'
import { useSelection } from '../../shared/navigation/useSelection'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedProjectId: null, selectedSessionId: null, requestedTab: null }) })

/** The picker beside the app's one selection rule, as the shell runs it. */
function Picker() {
  useSelection()
  return <ProjectPicker />
}

it('selects the first loaded project, clears the session when switching, and creates a named project', async () => {
  const fetchMock = mockApi((url, init) => {
    if (url === '/projects/' && init?.method === 'POST') return jsonResponse({ id: 3, name: 'Bridge' })
    if (url === '/projects') return jsonResponse([{ id: 1, name: 'North' }, { id: 2, name: 'South' }])
    if (url.endsWith('/sessions')) return jsonResponse([])
    if (url === '/sessions/20') return jsonResponse({ id: 20, project_id: 1 })
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<Picker />)
  const select = await screen.findByRole('combobox')
  await waitFor(() => expect(useMapStore.getState().selectedProjectId).toBe(1))
  useMapStore.setState({ selectedSessionId: 20 })
  await userEvent.selectOptions(select, '2')
  expect(useMapStore.getState()).toMatchObject({ selectedProjectId: 2, selectedSessionId: null })
  await userEvent.selectOptions(select, '__new__')
  const name = screen.getByRole('textbox', { name: 'New project name' })
  expect(document.activeElement).toBe(name)
  await userEvent.type(name, ' Bridge {Enter}')
  await waitFor(() => expect(useMapStore.getState().selectedProjectId).toBe(3))
  const request = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')
  expect(JSON.parse(String(request?.[1]?.body))).toEqual({ name: 'Bridge' })
})

it('shows why a project delete was blocked and offers the Compare tab', async () => {
  mockApi((url, init) => {
    if (url === '/projects/1' && init?.method === 'DELETE') return jsonResponse({ detail: 'Session 1 is used by comparison 7. Delete the comparison first (in the Compare tab); nothing was deleted.' }, 409)
    if (url === '/projects') return jsonResponse([{ id: 1, name: 'North' }])
    if (url === '/projects/1/sessions') return jsonResponse([])
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<Picker />)
  await waitFor(() => expect(useMapStore.getState().selectedProjectId).toBe(1))
  await userEvent.click(await screen.findByRole('button', { name: 'Delete selected project' }))
  const warning = screen.getByRole('alertdialog').textContent
  expect(warning).toContain('photos uploaded through the browser')
  expect(warning).toContain('Folders imported in place are kept.')
  await userEvent.click(screen.getByRole('button', { name: 'Delete project' }))
  expect((await screen.findByRole('alert')).textContent).toContain('used by comparison 7')
  await userEvent.click(screen.getByRole('button', { name: 'Open Compare' }))
  expect(useMapStore.getState().requestedTab).toBe('compare')
  expect(screen.queryByRole('alertdialog')).toBeNull()
})
