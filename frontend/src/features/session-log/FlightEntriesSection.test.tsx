// @vitest-environment jsdom
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import FlightEntriesSection from './FlightEntriesSection'
import { useToast } from '../../shared/hooks/useToast'
import { jsonResponse, mockApi } from '../../test/api'
import type { FlightEntry } from '../../types/api'

const entry: FlightEntry = {
  id: 4,
  session_id: 1,
  battery_id: 'B-12',
  start_pct: 98,
  end_pct: 24,
  duration_s: 720,
  notes: 'windy',
  created_at: '2026-01-02T03:04:05Z',
}

const DELETE_PATH = '/sessions/1/flight-entries/4'
const DELETE_BUTTON = 'Delete battery B-12'

/** Stubs the list fetch; `onDelete` decides what the DELETE returns. */
function stubFetch(onDelete: () => Response) {
  const deleteCalls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/sessions/1/flight-entries' && !init?.method) {
      return new Response(JSON.stringify([entry]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url === DELETE_PATH && init?.method === 'DELETE') {
      deleteCalls.push(url)
      return onDelete()
    }
    throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`)
  }))
  return deleteCalls
}

function renderSection() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <FlightEntriesSection sessionId={1} />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useToast.setState({ toasts: [] })
})

it('adds a battery from the form, and shows what is wrong with it first', async () => {
  const sent: unknown[] = []
  mockApi((url, init) => {
    if (init?.method === 'POST') {
      sent.push([url, JSON.parse(String(init.body))])
      return jsonResponse(entry)
    }
    return jsonResponse(sent.length ? [entry] : [])
  })
  renderSection()
  expect(await screen.findByText('No batteries noted yet.')).toBeTruthy()

  await userEvent.click(screen.getByRole('button', { name: 'Add battery' }))
  await userEvent.click(screen.getByRole('button', { name: 'Add' }))
  expect(screen.getByRole('alert').textContent).toBe('Name the battery.')

  await userEvent.type(screen.getByLabelText('Battery'), 'B-12')
  await userEvent.type(screen.getByLabelText('Charge at the start, in %'), '98')
  await userEvent.type(screen.getByLabelText('Charge at the end, in %'), '24')
  await userEvent.type(screen.getByLabelText('Time in minutes'), '12')
  await userEvent.type(screen.getByLabelText('Note'), 'windy{Enter}')

  const row = await screen.findByRole('row', { name: /B-12/ })
  expect(row.textContent).toBe('B-1298% to 24%windy12 min')
  expect(sent).toEqual([['/sessions/1/flight-entries', { battery_id: 'B-12', start_pct: 98, end_pct: 24, duration_s: 720, notes: 'windy' }]])
  expect(screen.queryByLabelText('Battery')).toBeNull()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add battery' }))
})

it('keeps the form when the server refuses the battery', async () => {
  mockApi((_url, init) => (init?.method === 'POST' ? jsonResponse({ detail: 'This session is archived' }, 409) : jsonResponse([])))
  renderSection()
  await userEvent.click(await screen.findByRole('button', { name: 'Add battery' }))
  await userEvent.type(screen.getByLabelText('Battery'), 'B-12{Enter}')
  expect((await screen.findByRole('alert')).textContent).toBe('This session is archived')
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByLabelText('Battery')).toBeNull()
})

describe('FlightEntriesSection delete', () => {
  it('names the entry it acts on and does not delete until the dialog is confirmed', async () => {
    const deleteCalls = stubFetch(() => new Response(null, { status: 204 }))
    renderSection()

    await userEvent.click(await screen.findByRole('button', { name: DELETE_BUTTON }))

    await screen.findByRole('alertdialog')
    expect(deleteCalls).toEqual([])

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(deleteCalls).toEqual([])
    expect(screen.queryByRole('alertdialog')).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: DELETE_BUTTON }))
    await userEvent.click(await screen.findByRole('button', { name: 'Delete entry' }))
    await waitFor(() => expect(deleteCalls).toEqual([DELETE_PATH]))
  })

  it('reports a refused delete and leaves the entry on screen', async () => {
    stubFetch(() => new Response(JSON.stringify({ detail: 'Flight entry is locked' }), {
      status: 409,
      headers: { 'content-type': 'application/json' },
    }))
    renderSection()

    await userEvent.click(await screen.findByRole('button', { name: DELETE_BUTTON }))
    await userEvent.click(await screen.findByRole('button', { name: 'Delete entry' }))

    await waitFor(() => {
      expect(useToast.getState().toasts).toEqual([
        expect.objectContaining({ message: 'Flight entry is locked', type: 'error' }),
      ])
    })
    expect(screen.getByText('B-12')).toBeTruthy()
    expect(screen.getByRole('button', { name: DELETE_BUTTON })).toBeTruthy()
  })
})
