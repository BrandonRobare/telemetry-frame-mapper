// level: component; area: ingest-import
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import SessionActions from './SessionActions'
import '../../test/dialog'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { listed } from '../../test/sessions'
import { useToast } from '../../shared/hooks/useToast'
import { useMapStore } from '../../shared/stores/mapStore'
import type { BulkSessionResponse, ListedSession } from '../../types/api'

beforeEach(() => { useToast.setState({ toasts: [] }) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ requestedTab: null }) })

type Outcome = Partial<BulkSessionResponse['outcomes'][number]> & { ok: boolean }

/** The window for these sessions. The server answers each change with these outcomes. */
async function open(sessions: ListedSession[], ...outcomes: Outcome[]) {
  const sent: unknown[] = []
  mockApi((url, init) => {
    if (url === '/projects') return jsonResponse([{ id: 1, name: 'North' }, { id: 2, name: 'South' }])
    if (url !== '/sessions/bulk') throw new Error(`Unexpected request: ${url}`)
    const body = JSON.parse(String(init.body)) as { operation: string; session_ids: number[] }
    sent.push(body)
    return jsonResponse({
      operation: body.operation,
      outcomes: body.session_ids.map((session_id, i) => ({ session_id, error: null, bundle_path: null, ...outcomes[i] })),
    })
  })
  const onDone = vi.fn()
  const onClose = vi.fn()
  renderWithQuery(<SessionActions sessions={sessions} onDone={onDone} onClose={onClose} />)
  await screen.findByRole('combobox', { name: 'Project' })
  return { sent, onDone, onClose }
}

const NORTH = listed(1, 'North field', { tags: ['roof'] })
const SOUTH = listed(2, 'South field', { project_id: 2 })
const said = () => useToast.getState().toasts.map((t) => t.message)
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const tags = () => screen.getByRole('textbox', { name: 'Tags, separated by commas' })

it('sends ids and tags, and stays with the session that could not be changed', async () => {
  const { sent, onDone, onClose } = await open([NORTH, SOUTH], { ok: true }, { ok: false, error: 'Session locked' })
  expect(screen.getByRole('dialog', { name: '2 sessions' })).toBeTruthy()
  await userEvent.type(tags(), 'survey, repeat')
  await userEvent.click(button('Add'))

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toBe('Tags added to North field. The rest could not be changed:South field: Session locked')
  expect(sent).toEqual([{ operation: 'add_tags', session_ids: [1, 2], tags: ['survey', 'repeat'] }])
  expect(onDone).toHaveBeenCalledWith([1])
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog', { name: 'South field' })).toBeTruthy()

  await userEvent.click(button('Add'))
  await waitFor(() => expect(sent).toHaveLength(2))
  expect(sent[1]).toMatchObject({ session_ids: [2] })
})

it('only replaces tags with a list that holds some', async () => {
  const { sent, onClose } = await open([NORTH], { ok: true })
  expect(screen.getByText('Now #roof')).toBeTruthy()
  expect(button('Replace').disabled).toBe(true)
  await userEvent.type(tags(), ' , , ')
  expect(button('Replace').disabled).toBe(true)
  await userEvent.type(tags(), 'roof, deck')
  await userEvent.click(button('Replace'))
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(sent).toEqual([{ operation: 'replace_tags', session_ids: [1], tags: ['roof', 'deck'] }])
  expect(said()).toEqual(['Tags replaced on North field'])
})

it('moves to a project and says so', async () => {
  const { sent, onClose } = await open([NORTH], { ok: true })
  expect(button('Move').disabled).toBe(true)
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Project' }), 'South')
  await userEvent.click(button('Move'))
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(sent).toEqual([{ operation: 'assign_project', session_ids: [1], project_id: 2 }])
  expect(said()).toEqual(['North field moved to South'])
})

it('saves a zip file and names it, but does not offer that for a drive', async () => {
  const { onClose } = await open([NORTH], { ok: true, bundle_path: '/data/exports/session_1_archive.zip' })
  await userEvent.click(button('Save to a zip file'))
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(said()).toEqual(['Saved as session_1_archive.zip in the exports folder'])

  cleanup()
  await open([listed(3, 'Drive to work', { source: 'tesla' })])
  expect(screen.queryByRole('button', { name: /zip/ })).toBeNull()
})

it('deletes only after DELETE is typed', async () => {
  const { sent, onDone } = await open([NORTH], { ok: true })
  await userEvent.click(button('Delete'))
  const asks = screen.getByRole('alertdialog', { name: 'Delete North field?' })
  expect(asks.textContent).toContain('photos uploaded through the browser')
  expect(asks.textContent).toContain('Folders imported in place are kept.')
  const word = screen.getByRole('textbox', { name: 'Type DELETE to go on' })
  expect(document.activeElement).toBe(word)
  await userEvent.type(word, 'delete{Enter}')
  expect(button('Delete session').disabled).toBe(true)
  expect(sent).toEqual([])
  await userEvent.clear(word)
  await userEvent.type(word, 'DELETE{Enter}')
  await waitFor(() => expect(onDone).toHaveBeenCalledWith([1]))
  expect(sent).toEqual([{ operation: 'delete', session_ids: [1], confirm: 'DELETE' }])
  expect(said()).toEqual(['North field deleted'])
})

it('names every session and its project before they are deleted, and cancels without a request', async () => {
  const { sent, onClose } = await open([NORTH, SOUTH, listed(3, 'Dam'), listed(4, 'Field', { project_id: null })])
  await userEvent.click(button('Delete'))
  screen.getByRole('alertdialog', { name: 'Delete 4 sessions (3 from 2 projects, 1 without a project)?' })
  expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
    'North field (North)', 'South field (South)', 'Dam (North)', 'Field (No project)',
  ])
  await userEvent.click(button('Cancel'))
  expect(onClose).toHaveBeenCalled()
  expect(sent).toEqual([])
})

it('offers Compare when a comparison stands in the way', async () => {
  const { onClose } = await open([NORTH], {
    ok: false,
    error: 'Session 1 is used by comparison 7. Delete the comparison first (in Projects, Compare); nothing was deleted.',
  })
  await userEvent.click(button('Delete'))
  await userEvent.type(screen.getByRole('textbox'), 'DELETE{Enter}')
  await userEvent.click(await screen.findByRole('button', { name: 'Open Compare' }))
  expect(useMapStore.getState().requestedTab).toBe('compare')
  expect(onClose).toHaveBeenCalled()
})

it('says when the request itself failed and keeps the window open', async () => {
  const { onClose } = await open([NORTH])
  mockApi(() => jsonResponse({ detail: 'Database is locked' }, 500))
  await userEvent.click(button('Save to a zip file'))
  expect((await screen.findByRole('alert')).textContent).toBe('Database is locked')
  expect(onClose).not.toHaveBeenCalled()
  expect(button('Save to a zip file').matches(':disabled')).toBe(false)
})
