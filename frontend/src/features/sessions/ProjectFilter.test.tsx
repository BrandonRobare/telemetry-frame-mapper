// level: component; area: ingest-import
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ProjectFilter from './ProjectFilter'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { listed } from '../../test/sessions'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedProjectId: null, selectedSessionId: null, requestedTab: null }) })

const SESSIONS = [listed(20, 'Barn'), listed(21, 'Creek'), listed(22, 'Quarry', { project_id: 2 })]
const selection = () => {
  const { selectedProjectId, selectedSessionId } = useMapStore.getState()
  return [selectedProjectId, selectedSessionId]
}
const names = () => screen.getAllByRole('button').map((b) => b.textContent)

function api(more: (url: string, init: RequestInit) => Response | undefined = () => undefined) {
  return mockApi((url, init) => {
    const answer = more(url, init)
    if (answer) return answer
    if (url === '/projects') return jsonResponse([{ id: 1, name: 'North' }, { id: 2, name: 'South' }])
    throw new Error(`Unexpected request: ${init.method} ${url}`)
  })
}

it('shows how many sessions each project has, and which one is chosen', async () => {
  api()
  useMapStore.setState({ selectedProjectId: 2 })
  renderWithQuery(<ProjectFilter sessions={[...SESSIONS, listed(23, 'Alone', { project_id: null })]} />)
  await screen.findByRole('button', { name: 'North 2' })
  expect(names()).toEqual(['All projects 4', 'North 2', 'South 1', 'No project 1', 'New project', 'Delete project'])
  expect(screen.getAllByRole('button', { pressed: true }).map((b) => b.textContent)).toEqual(['South 1'])
})

it('lets go of the open session only where it is not among those shown', async () => {
  api()
  useMapStore.setState({ selectedProjectId: 1, selectedSessionId: 20 })
  renderWithQuery(<ProjectFilter sessions={SESSIONS} />)
  await userEvent.click(await screen.findByRole('button', { name: 'All projects 3' }))
  expect(selection()).toEqual(['all', 20])
  await userEvent.click(screen.getByRole('button', { name: 'North 2' }))
  expect(selection()).toEqual([1, 20])
  await userEvent.click(screen.getByRole('button', { name: 'South 1' }))
  expect(selection()).toEqual([2, null])
})

it('has no "No project" while every session is in one', async () => {
  api()
  renderWithQuery(<ProjectFilter sessions={SESSIONS} />)
  await screen.findByRole('button', { name: 'North 2' })
  expect(names()).not.toContain('No project 0')
  expect(screen.queryByRole('button', { name: 'Delete project' })).toBeNull()
})

it('creates a project and goes to it, or says why the name is refused', async () => {
  const sent: unknown[] = []
  api((url, init) => {
    if (url !== '/projects/' || init.method !== 'POST') return undefined
    sent.push(JSON.parse(String(init.body)))
    return sent.length === 1
      ? jsonResponse({ detail: 'There is a project named North already.' }, 409)
      : jsonResponse({ id: 3, name: 'Bridge' })
  })
  useMapStore.setState({ selectedProjectId: 1, selectedSessionId: 20 })
  renderWithQuery(<ProjectFilter sessions={SESSIONS} />)
  await userEvent.click(await screen.findByRole('button', { name: 'New project' }))
  const name = screen.getByRole('textbox', { name: 'New project name' })
  expect(document.activeElement).toBe(name)
  await userEvent.type(name, '  {Enter}')
  expect(sent).toEqual([])
  await userEvent.type(name, 'North{Enter}')
  expect((await screen.findByRole('alert')).textContent).toBe('There is a project named North already.')
  await userEvent.clear(name)
  await userEvent.type(name, ' Bridge {Enter}')
  await waitFor(() => expect(selection()).toEqual([3, null]))
  expect(sent).toEqual([{ name: 'North' }, { name: 'Bridge' }])
  expect(screen.queryByRole('textbox')).toBeNull()
})

it('puts the name away with Escape', async () => {
  api()
  renderWithQuery(<ProjectFilter sessions={SESSIONS} />)
  await userEvent.click(await screen.findByRole('button', { name: 'New project' }))
  await userEvent.keyboard('Bri{Escape}')
  expect(screen.queryByRole('textbox')).toBeNull()
})

it('deletes a project and moves on to the next one', async () => {
  const requests = api((url, init) => (url === '/projects/1' && init.method === 'DELETE' ? new Response(null, { status: 204 }) : undefined))
  useMapStore.setState({ selectedProjectId: 1, selectedSessionId: 20 })
  renderWithQuery(<ProjectFilter sessions={SESSIONS} />)
  await userEvent.click(await screen.findByRole('button', { name: 'Delete project' }))
  expect(requests.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false)
  const asks = screen.getByRole('alertdialog', { name: 'Delete North?' })
  await userEvent.click([...asks.querySelectorAll('button')].find((b) => b.textContent === 'Delete project')!)
  await waitFor(() => expect(selection()).toEqual([2, null]))
  expect(screen.queryByRole('alertdialog')).toBeNull()
})

it('shows why a project cannot be deleted and offers Compare', async () => {
  api((url, init) => (url === '/projects/1' && init.method === 'DELETE'
    ? jsonResponse({ detail: 'Session 20 is used by comparison 7; nothing was deleted.', blocking_references: [{ type: 'comparison', id: 7 }] }, 409)
    : undefined))
  useMapStore.setState({ selectedProjectId: 1 })
  renderWithQuery(<ProjectFilter sessions={SESSIONS} />)
  await userEvent.click(await screen.findByRole('button', { name: 'Delete project' }))
  const asks = screen.getByRole('alertdialog')
  expect(asks.textContent).toContain('photos uploaded through the browser')
  expect(asks.textContent).toContain('Folders imported in place are kept.')
  await userEvent.click([...asks.querySelectorAll('button')].find((b) => b.textContent === 'Delete project')!)
  expect((await screen.findByRole('alert')).textContent).toContain('used by comparison 7')
  await userEvent.click(screen.getByRole('button', { name: 'Open Compare' }))
  expect(useMapStore.getState().requestedTab).toBe('compare')
  expect(screen.queryByRole('alertdialog')).toBeNull()
})
