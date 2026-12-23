// level: component; area: ingest-import
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ImportModal from './ImportModal'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedProjectId: null, selectedSessionId: null }) })

it('focuses the name, traps focus at both ends, and restores focus after idle ESC', async () => {
  mockApi(() => jsonResponse({ status: 'ok' }))
  function Harness() {
    const [open, setOpen] = useState(false)
    return <><button onClick={() => setOpen(true)}>Import flight</button><ImportModal open={open} onClose={() => setOpen(false)} /></>
  }
  renderWithQuery(<Harness />)
  const trigger = screen.getByRole('button', { name: 'Import flight' })
  await userEvent.click(trigger)
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Session name')))
  screen.getByRole('button', { name: 'Close' }).focus()
  await userEvent.tab({ shift: true })
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }))
  await userEvent.tab()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }))
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(trigger)
})

it('ignores ESC during upload, aborts the chunk on cancel, and cancels the reservation', async () => {
  let chunkSignal: AbortSignal | null = null
  const fetchMock = mockApi((url, init) => {
    if (url === '/health') return jsonResponse({ status: 'ok' })
    if (url === '/uploads/imports/start') return jsonResponse({ upload_id: 'upload-1', chunk_size: 1024 })
    if (url === '/uploads/imports/upload-1/chunk') {
      chunkSignal = init.signal as AbortSignal
      return new Promise((_resolve, reject) => chunkSignal!.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError'))))
    }
    if (url === '/uploads/imports/upload-1/cancel') return jsonResponse({ status: 'cancelled' })
    throw new Error(`Unexpected request: ${url}`)
  })
  const onClose = vi.fn()
  const { container } = renderWithQuery(<ImportModal open onClose={onClose} />)
  await userEvent.type(screen.getByLabelText('Session name'), 'Survey')
  // The native folder chooser is hidden; user-event supplies its FileList.
  await userEvent.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, new File(['jpeg'], 'frame.jpg', { type: 'image/jpeg' }))
  await userEvent.click(screen.getByRole('button', { name: 'Upload & Import' }))
  await waitFor(() => expect(chunkSignal).not.toBeNull())
  await userEvent.keyboard('{Escape}')
  expect(onClose).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel upload' }))
  expect(chunkSignal!.aborted).toBe(true)
  expect(await screen.findByText('Upload cancelled.')).toBeTruthy()
  expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/cancel'))[0]?.[1]).toMatchObject({ method: 'POST', credentials: 'include' })
  expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/complete'))).toBe(false)
  await userEvent.keyboard('{Escape}')
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('lets ESC close the modal once import progress becomes unavailable', async () => {
  // Server lost the in-memory progress (#507): the Close button works, so ESC must too.
  let status = 'running'
  mockApi((url) => {
    if (url === '/health') return jsonResponse({ status: 'ok' })
    if (url === '/sessions/import') return jsonResponse({ id: 7, name: 'Survey' })
    if (url === '/sessions/7/progress') return jsonResponse({ processed: 0, total: 1, status })
    return jsonResponse([])
  })
  const onClose = vi.fn()
  renderWithQuery(<ImportModal open onClose={onClose} />)
  // The dialog focuses the name box shortly after opening; typing sooner would lose focus.
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Session name')))
  await userEvent.type(screen.getByLabelText('Session name'), 'Survey')
  await userEvent.click(screen.getByRole('button', { name: 'Server path' }))
  await userEvent.type(screen.getByLabelText('Path inside imports/ folder'), 'synthetic-frames')
  await userEvent.click(screen.getByRole('button', { name: 'Import' }))
  await screen.findByRole('button', { name: 'Importing…' })
  status = 'unknown'
  await screen.findByRole('button', { name: 'Close' }, { timeout: 4000 })
  await userEvent.keyboard('{Escape}')
  expect(onClose).toHaveBeenCalledTimes(1)
}, 10000)

it.each(['browser', 'server-path'])('imports into the selected project and lists the session at once (%s)', async (mode) => {
  useMapStore.setState({ selectedProjectId: 5, selectedSessionId: 1 })
  const session = { id: 7, name: 'Roof', project_id: 5, photo_count: 0, usable_count: 0 }
  const fetchMock = mockApi((url) => {
    if (url === '/health') return jsonResponse({ status: 'ok' })
    if (url === '/projects/5/sessions') return new Promise<Response>(() => {})
    if (url === '/uploads/imports/start') return jsonResponse({ upload_id: 'u', chunk_size: 1024 })
    if (url === '/uploads/imports/u/complete') return jsonResponse({ upload_id: 'u', session })
    if (url === '/sessions/import') return jsonResponse(session)
    if (url === '/sessions/7/progress') return jsonResponse({ processed: 0, total: 1, status: 'running' })
    return jsonResponse({})
  })
  const { client, container } = renderWithQuery(<ImportModal open onClose={() => {}} />)
  client.setQueryData(['sessions', 5], [{ id: 1, name: 'Old', project_id: 5 }])
  // The dialog focuses the name box shortly after opening; typing sooner would lose focus.
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Session name')))
  await userEvent.type(screen.getByLabelText('Session name'), 'Roof')
  if (mode === 'browser') {
    await userEvent.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, new File(['jpeg'], 'a.jpg', { type: 'image/jpeg' }))
    await userEvent.click(screen.getByRole('button', { name: 'Upload & Import' }))
  } else {
    await userEvent.click(screen.getByRole('button', { name: /server path/i }))
    await userEvent.type(screen.getByLabelText(/folder/i), 'card')
    await userEvent.click(screen.getByRole('button', { name: /^(start )?import/i }))
  }
  await waitFor(() => expect(useMapStore.getState().selectedSessionId).toBe(7))
  const sent = fetchMock.mock.calls.find(([url]) => url === (mode === 'browser' ? '/uploads/imports/start' : '/sessions/import'))
  expect(JSON.parse(String(sent![1]!.body))).toMatchObject({ name: 'Roof', project_id: 5 })
  expect((client.getQueryData(['sessions', 5]) as { id: number }[]).map((s) => s.id)).toEqual([7, 1])
})
