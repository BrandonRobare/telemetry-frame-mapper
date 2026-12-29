// level: component; area: ingest-import
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import BulkSessionOperations from './BulkSessionOperations'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import type { Session } from '../../types/api'
import { useMapStore } from '../../shared/stores/mapStore'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ requestedTab: null }) })

it('posts selected IDs and tags, reports partial failure, and retains only failed selections', async () => {
  const fetchMock = mockApi((url, init) => {
    if (url === '/projects') return jsonResponse([])
    if (url === '/sessions/bulk' && init?.method === 'POST') return jsonResponse({ operation: 'add_tags', outcomes: [{ session_id: 1, ok: true }, { session_id: 2, ok: false, error: 'Session locked' }] })
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<BulkSessionOperations sessions={[{ id: 1, name: 'North field' }, { id: 2, name: 'South field' }] as Session[]} />)
  await userEvent.click(screen.getByText('Bulk'))
  await userEvent.click(screen.getByRole('button', { name: 'All' }))
  await userEvent.type(screen.getByLabelText('Bulk session tags'), 'survey, repeat')
  await userEvent.click(screen.getByRole('button', { name: 'Add' }))
  expect(await screen.findByText('#2: Session locked')).toBeTruthy()
  expect(JSON.parse(String(fetchMock.mock.calls.find(([url]) => url === '/sessions/bulk')?.[1]?.body))).toEqual({ operation: 'add_tags', session_ids: [1, 2], tags: ['survey', 'repeat'] })
  expect((screen.getByRole('checkbox', { name: /^North field/ }) as HTMLInputElement).checked).toBe(false)
  expect((screen.getByRole('checkbox', { name: /^South field/ }) as HTMLInputElement).checked).toBe(true)
})

it('requires explicit DELETE confirmation before posting a destructive request', async () => {
  const fetchMock = mockApi((url, init) => {
    if (url === '/projects') return jsonResponse([])
    if (url === '/sessions/bulk' && init.method === 'POST') return jsonResponse({ operation: 'delete', outcomes: [{ session_id: 1, ok: true }] })
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<BulkSessionOperations sessions={[{ id: 1, name: 'North field' }] as Session[]} />)
  await userEvent.click(screen.getByText('Bulk'))
  await userEvent.click(screen.getByRole('checkbox', { name: /^North field/ }))
  const remove = screen.getByRole('button', { name: 'Delete' })
  expect((remove as HTMLButtonElement).disabled).toBe(true)
  expect(screen.getByText('Delete also removes photos uploaded through the browser. Folders imported in place are kept.')).toBeTruthy()
  await userEvent.type(screen.getByLabelText('Confirm bulk delete'), 'DELETE')
  await userEvent.click(remove)
  await userEvent.click(screen.getByRole('button', { name: 'Delete sessions' }))
  expect(await screen.findByText('1 completed')).toBeTruthy()
  const request = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')
  expect(JSON.parse(String(request?.[1]?.body))).toEqual({ operation: 'delete', session_ids: [1], confirm: 'DELETE' })
})

it('offers Compare when a comparison blocks a delete', async () => {
  mockApi((url) => {
    if (url === '/projects') return jsonResponse([])
    if (url === '/sessions/bulk') return jsonResponse({ operation: 'delete', outcomes: [{ session_id: 1, ok: false, error: 'Session 1 is used by comparison 7. Delete the comparison first (in Projects, Compare); nothing was deleted.' }] })
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<BulkSessionOperations sessions={[{ id: 1, name: 'North field' }] as Session[]} />)
  await userEvent.click(screen.getByText('Bulk'))
  await userEvent.click(screen.getByRole('checkbox', { name: /^North field/ }))
  await userEvent.type(screen.getByLabelText('Confirm bulk delete'), 'DELETE')
  await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
  await userEvent.click(screen.getByRole('button', { name: 'Delete sessions' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Open Compare' }))
  expect(useMapStore.getState().requestedTab).toBe('compare')
})

it('names every session and its project before deletion and cancels without posting', async () => {
  const fetchMock = mockApi(() => jsonResponse([{ id: 1, name: 'North' }, { id: 2, name: 'South' }]))
  renderWithQuery(<BulkSessionOperations sessions={[
    { id: 1, name: 'Bridge', project_id: 1 },
    { id: 2, name: 'Quarry', project_id: 2 },
    { id: 3, name: 'Dam', project_id: 1 },
    { id: 4, name: 'Field', project_id: null },
  ] as Session[]} />)
  await userEvent.click(screen.getByText('Bulk'))
  await userEvent.click(screen.getByRole('button', { name: 'All' }))
  await userEvent.type(screen.getByLabelText('Confirm bulk delete'), 'DELETE')
  await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
  const dialog = screen.getByRole('alertdialog', { name: 'Delete 4 sessions (3 from 2 projects, 1 without a project)?' })
  expect(Array.from(dialog.querySelectorAll('li'), (li) => li.textContent)).toEqual([
    'Bridge · North', 'Quarry · South', 'Dam · North', 'Field · No project',
  ])
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
})

it('only replaces tags with a nonempty list', async () => {
  const fetchMock = mockApi((url) => url === '/projects' ? jsonResponse([]) :
    jsonResponse({ operation: 'replace_tags', outcomes: [{ session_id: 1, ok: true }] }))
  renderWithQuery(<BulkSessionOperations sessions={[{ id: 1, name: 'Bridge' }] as Session[]} />)
  await userEvent.click(screen.getByText('Bulk'))
  await userEvent.click(screen.getByRole('button', { name: 'All' }))
  const replace = screen.getByRole('button', { name: 'Replace' }) as HTMLButtonElement
  expect(replace.disabled).toBe(true)
  await userEvent.type(screen.getByLabelText('Bulk session tags'), ' , , ')
  expect(replace.disabled).toBe(true)
  await userEvent.type(screen.getByLabelText('Bulk session tags'), 'roof, deck')
  await userEvent.click(replace)
  await screen.findByText('1 completed')
  const request = fetchMock.mock.calls.find(([url]) => url === '/sessions/bulk')
  expect(JSON.parse(String(request?.[1]?.body))).toEqual({ operation: 'replace_tags', session_ids: [1], tags: ['roof', 'deck'] })
})
