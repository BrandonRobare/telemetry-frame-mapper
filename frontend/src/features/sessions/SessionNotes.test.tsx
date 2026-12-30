// level: component; area: ingest-import
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import SessionNotes from './SessionNotes'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import type { Session } from '../../types/api'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const session = { id: 4, name: 'Roof', notes: 'Light wind from the west.', tags: ['baseline', 'field'] } as Session
const edit = () => screen.getByRole('button', { name: 'Edit notes and tags' })

it('shows them to read, and changes both at once', async () => {
  const saved = { ...session, notes: 'Gusty.', tags: ['baseline', 'roof'] }
  const fetchMock = mockApi(() => jsonResponse(saved))
  const { client } = renderWithQuery(<SessionNotes session={session} />)
  expect(screen.getByText('Light wind from the west.', { exact: false }).textContent).toBe('Light wind from the west. #baseline #field')
  expect(screen.queryByRole('textbox')).toBeNull()

  await userEvent.click(edit())
  const notes = screen.getByLabelText<HTMLTextAreaElement>('Notes')
  expect(document.activeElement).toBe(notes)
  expect(notes.value).toBe('Light wind from the west.')
  await userEvent.clear(notes)
  await userEvent.type(notes, 'Gusty.')
  const tags = screen.getByLabelText<HTMLInputElement>('Tags')
  expect(tags.value).toBe('baseline, field')
  await userEvent.clear(tags)
  await userEvent.type(tags, 'baseline, roof,')
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))

  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
  const [url, init] = fetchMock.mock.calls[0]!
  expect([url, init!.method, JSON.parse(init!.body as string)]).toEqual(['/sessions/4', 'PATCH', { notes: 'Gusty.', tags: ['baseline', 'roof'] }])
  expect(client.getQueryData(['session', 4])).toEqual(saved)
  expect(document.activeElement).toBe(edit())
})

it('keeps what was written when it could not be saved', async () => {
  mockApi(() => jsonResponse({ detail: 'disk is full' }, 507))
  renderWithQuery(<SessionNotes session={{ ...session, id: 5 }} />)
  await userEvent.click(edit())
  await userEvent.type(screen.getByLabelText('Notes'), ' Gusty.')
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Could not save.')
  expect(screen.getByLabelText<HTMLTextAreaElement>('Notes').value).toBe('Light wind from the west. Gusty.')
})

it('still has what was typed after a look at another screen, but not for another session', async () => {
  mockApi(() => jsonResponse(null))
  const roof = { ...session, id: 6, imported_at: '2026-10-01T00:00:00Z' }
  const { unmount } = renderWithQuery(<SessionNotes session={roof} />)
  await userEvent.click(edit())
  await userEvent.type(screen.getByLabelText('Notes'), ' Gusty.')
  unmount()

  const other = renderWithQuery(<SessionNotes session={{ ...roof, imported_at: '2026-10-02T00:00:00Z' }} />)
  expect(screen.queryByRole('textbox')).toBeNull()
  other.unmount()

  renderWithQuery(<SessionNotes session={roof} />)
  const notes = screen.getByLabelText<HTMLTextAreaElement>('Notes')
  expect(notes.value).toBe('Light wind from the west. Gusty.')
  expect(document.activeElement).not.toBe(notes)
  await userEvent.click(edit())
  await userEvent.click(edit())
  expect(screen.getByLabelText<HTMLTextAreaElement>('Notes').value).toBe('Light wind from the west. Gusty.')
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await userEvent.click(edit())
  expect(screen.getByLabelText<HTMLTextAreaElement>('Notes').value).toBe('Light wind from the west.')
})

it('throws a draft away on Cancel', async () => {
  const fetchMock = mockApi(() => jsonResponse(null))
  renderWithQuery(<SessionNotes session={{ ...session, notes: null, tags: [] }} />)
  expect(screen.getByText('No notes yet.')).toBeTruthy()
  await userEvent.click(edit())
  await userEvent.type(screen.getByLabelText('Notes'), 'Gusty.')
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.getByText('No notes yet.')).toBeTruthy()
  expect(fetchMock).not.toHaveBeenCalled()
  await userEvent.click(edit())
  expect(screen.getByLabelText<HTMLTextAreaElement>('Notes').value).toBe('')
})

it('shows tags without notes', () => {
  renderWithQuery(<SessionNotes session={{ ...session, notes: null }} />)
  expect(screen.getByText('#baseline #field')).toBeTruthy()
  expect(screen.queryByText('No notes yet.')).toBeNull()
})
