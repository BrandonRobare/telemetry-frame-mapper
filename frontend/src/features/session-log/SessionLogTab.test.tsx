// level: component; area: flight-log-gps
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import SessionLogTab from './SessionLogTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { listed } from '../../test/sessions'
import { useMapStore } from '../../shared/stores/mapStore'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedSessionId: null, requestedTab: null }) })

/** The lines of "What happened", without their times. */
const happened = () => within(screen.getByRole('region', { name: 'What happened' })).getAllByRole('listitem').map((li) => li.lastChild?.textContent)

function show(session: object, answers: Record<string, unknown> = {}) {
  useMapStore.setState({ selectedSessionId: 4 })
  const fetchMock = mockApi((url) => {
    if (url === '/sessions/4') return jsonResponse(session)
    const [status, body] = (answers[url] as [number, unknown] | undefined) ?? [200, []]
    return jsonResponse(body, status)
  })
  renderWithQuery(<SessionLogTab />)
  return fetchMock
}

it('offers Overview without a session, and asks for nothing', async () => {
  const fetchMock = mockApi(() => { throw new Error('Unexpected request') })
  renderWithQuery(<SessionLogTab />)
  await userEvent.click(screen.getByRole('button', { name: 'Open Overview' }))
  expect(useMapStore.getState().requestedTab).toBe('overview')
  expect(fetchMock).not.toHaveBeenCalled()
})

it('tells what happened from the first photo to the last run', async () => {
  show(listed(4, 'Barn roof'), {
    '/images?session_id=4': [200, [
      { id: 2, timestamp: '2026-10-14T10:05:00' }, { id: 1, timestamp: '2026-10-14T10:02:00' }, { id: 3, timestamp: null },
    ]],
    '/session-log?session_id=4': [200, [
      { id: 2, event_type: 'raw_frames_deleted', timestamp: '2026-10-16T10:00:00Z', message: null },
      // The camera's clock was ahead of this computer's.
      { id: 1, event_type: 'import_complete', timestamp: '2026-10-13T20:00:00Z', message: 'Imported 3 photos, 3 usable' },
    ]],
    '/jobs/?session_id=4&limit=200': [200, [
      { id: 9, session_id: 4, status: 'running_gsplat', started_at: '2026-10-17T10:00:00Z', completed_at: null },
      { id: 8, session_id: 4, status: 'failed', started_at: '2026-10-15T10:00:00Z', completed_at: '2026-10-15T10:01:00Z' },
    ]],
  })
  await waitFor(() => expect(happened()).toEqual([
    'First photo', 'Last photo, 3 in all', 'Imported 3 photos, 3 usable', 'Run 8 failed', 'raw frames deleted',
  ]))
  expect(screen.getByRole('region', { name: 'Defects' })).toBeTruthy()
  expect(screen.getByRole('region', { name: 'Batteries' })).toBeTruthy()
  expect(screen.getByRole('region', { name: 'Notes and tags' })).toBeTruthy()
})

it('takes the import from the session when the log has none', async () => {
  show(listed(4, 'Barn roof'))
  await waitFor(() => expect(happened()).toEqual(['Imported']))
})

it('asks nothing about defects, batteries or photos of a drive', async () => {
  const fetchMock = show(listed(4, 'Saturday drive', { source: 'tesla' }), {
    '/jobs/queue?job_type=tesla_scene&limit=200': [200, [
      { id: 6, target_id: 4, status: 'completed', started_at: '2026-10-15T10:00:00Z', completed_at: '2026-10-15T10:01:00Z' },
      { id: 7, target_id: 5, status: 'completed', started_at: '2026-10-15T10:00:00Z', completed_at: '2026-10-15T10:01:00Z' },
    ]],
  })
  await waitFor(() => expect(happened()).toEqual(['Imported', 'Dashcam scene complete']))
  expect(screen.queryByRole('region', { name: 'Defects' })).toBeNull()
  expect(fetchMock.mock.calls.map(([url]) => url).sort()).toEqual([
    '/jobs/queue?job_type=tesla_scene&limit=200', '/session-log?session_id=4', '/sessions/4',
  ])
})

it('says so when the log cannot be read', async () => {
  show(listed(4, 'Barn roof'), { '/session-log?session_id=4': [404, { detail: 'Unavailable' }] })
  expect(await screen.findByText(/Could not load what happened/)).toBeTruthy()
})
