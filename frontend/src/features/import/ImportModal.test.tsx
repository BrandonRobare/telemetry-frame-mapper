// level: component; area: ingest-import
import '../../test/dialog'
import { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import OverviewTab from '../overview/OverviewTab'
import ImportModal from './ImportModal'
import { useToast } from '../../shared/hooks/useToast'
import { useMapStore } from '../../shared/stores/mapStore'
import { asksForRuns, jsonResponse, mockApi, renderWithQuery } from '../../test/api'

beforeEach(() => {
  let n = 0
  URL.createObjectURL = vi.fn(() => `blob:${n++}`)
  URL.revokeObjectURL = vi.fn()
  useMapStore.setState({ selectedProjectId: 5, selectedSessionId: 1, requestedTab: null })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useToast.setState({ toasts: [] }) })

const SESSION = { id: 7, name: 'Roof', project_id: 5, source: 'drone', photo_count: 0, usable_count: 0 }
const PHOTOS = Array.from({ length: 75 }, (_, i) => ({ id: i + 1, session_id: 7, usable: i > 3, flag: i > 3 ? 'good' : 'blurry', timestamp: '2026-10-14T10:00:00' }))
const REPORT = {
  safe_to_reconstruct: 'yes', total_frames: 75, usable_frames: 71, gps_completeness_pct: 100, timestamp_completeness_pct: 100,
  blur_pct: 5, blurry_frames: 4, exposure_issue_pct: 0, warnings: [],
}

type Answer = (init: RequestInit) => Response | Promise<Response>

/** A server that takes an import and reads until `progress` is changed. */
function server(own: Record<string, Answer> = {}) {
  const state = { progress: { status: 'running', processed: 12, total: 75 } as Record<string, unknown> }
  const fetchMock = mockApi((url, init) => {
    if (own[url]) return own[url](init)
    if (url === '/projects') return jsonResponse([{ id: 5, name: 'Farm' }, { id: 6, name: 'Creek' }])
    if (url === '/uploads/imports/start') return jsonResponse({ upload_id: 'u', chunk_size: 1024 })
    if (url === '/uploads/imports/u/complete') return jsonResponse({ upload_id: 'u', session: SESSION })
    if (url === '/sessions/import') return jsonResponse(SESSION)
    if (url === '/sessions/7') return jsonResponse({ ...SESSION, photo_count: 75, usable_count: 71 })
    if (url === '/sessions/7/progress') return jsonResponse(state.progress)
    if (url === '/sessions/7/quick-report') return jsonResponse(REPORT)
    if (url === '/images?session_id=7') return jsonResponse(PHOTOS)
    return jsonResponse([])
  })
  const sent = (path: string) => {
    const call = fetchMock.mock.calls.find(([url]) => url === path)
    return call && JSON.parse(String(call[1]?.body)) as Record<string, unknown>
  }
  return { state, sent, calls: () => fetchMock.mock.calls.map(([url]) => url), fetchMock }
}

function photo(path: string) {
  return Object.defineProperty(new File(['jpeg'], path.split('/').at(-1)!, { type: 'image/jpeg' }), 'webkitRelativePath', { value: path })
}
const folderOf = (name: string, n = 3) => Array.from({ length: n }, (_, i) => photo(`${name}/${i}.jpg`))
/** The browser's own folder window is hidden, and this is what it hands over. */
const choose = (files: File[]) => fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files } })

const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name })
const nameField = () => screen.getByLabelText<HTMLInputElement>(/^Session name/)
const title = () => document.querySelector('dialog > header > h2')!
const focused = () => document.activeElement
const titleFocused = () => waitFor(() => expect(focused()).toBe(title()))

it('starts at the folder, says what is missing and gives the focus back', async () => {
  server()
  function Harness() {
    const [open, setOpen] = useState(false)
    return <><button onClick={() => setOpen(true)}>Import flight</button>{open && <ImportModal onClose={() => setOpen(false)} />}</>
  }
  renderWithQuery(<Harness />)
  await userEvent.click(button('Import flight'))
  expect(screen.getByRole('dialog', { name: 'Import' })).toBeTruthy()
  expect(focused()).toBe(button('Choose a folder'))

  const go = button('Upload and import')
  const missing = () => document.getElementById(go.getAttribute('aria-describedby') ?? '')?.textContent
  expect(go.disabled).toBe(true)
  expect(missing()).toBe('Choose a folder with photos first.')
  choose([photo('a.jpg')]) // no folder, so there is no name to take
  expect(missing()).toBe('Give the session a name first.')
  expect(focused()).toBe(nameField())
  await userEvent.type(nameField(), 'Roof')
  expect([go.disabled, missing()]).toEqual([false, undefined])

  await userEvent.click(button('Close'))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('shows fourteen of the photos before the upload, and gives their addresses back', async () => {
  server()
  const { unmount } = renderWithQuery(<ImportModal onClose={() => {}} />)
  choose([...folderOf('North field', 75), photo('North field/notes.txt'), photo('North field/.DS_Store')])
  const pictures = document.querySelectorAll('.fm-few > img')
  expect(pictures).toHaveLength(14)
  expect(pictures[0]!.getAttribute('src')).toBe('blob:0')
  expect(screen.getByText('North field').parentElement!.textContent).toBe('North field 75 photos, 300 B')
  expect(screen.getByText('1 file left out, as only JPEG photos can be used: notes.txt')).toBeTruthy()

  choose(folderOf('South field', 2))
  expect(document.querySelectorAll('.fm-few > img')).toHaveLength(2)
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(14)
  unmount()
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(16)
})

it('says so when there is no photo in the folder', () => {
  server()
  renderWithQuery(<ImportModal onClose={() => {}} />)
  choose([photo('Card/a.mp4'), photo('Card/b.srt'), photo('Card/c.txt'), photo('Card/d.txt')])
  expect(screen.getByText('There is no JPEG photo in it, only a.mp4, b.srt, c.txt and 1 more.')).toBeTruthy()
  expect(button('Upload and import').disabled).toBe(true)
})

it('takes the name of the folder, but never over a typed one', async () => {
  server()
  renderWithQuery(<ImportModal onClose={() => {}} />)
  choose(folderOf('North field'))
  expect(screen.getByLabelText<HTMLInputElement>('Session name, from the folder').value).toBe('North field')
  choose(folderOf('South field'))
  expect(nameField().value).toBe('South field')

  await userEvent.clear(nameField())
  await userEvent.type(nameField(), 'Mine')
  choose(folderOf('East field'))
  expect(screen.getByLabelText<HTMLInputElement>('Session name').value).toBe('Mine')
  await userEvent.clear(nameField())
  choose(folderOf('West field'))
  expect(nameField().value).toBe('West field')

  await userEvent.click(button('Folder on the server'))
  expect(focused()).toBe(screen.getByLabelText('Folder in imports/ on the server'))
  await userEvent.type(screen.getByLabelText('Folder in imports/ on the server'), 'may/field-a')
  expect(nameField().value).toBe('field-a')
  await userEvent.type(screen.getByLabelText('Folder in imports/ on the server'), '/..')
  expect(button('Import').disabled).toBe(true)
  expect(screen.getByText(/has to lie in imports/)).toBeTruthy()
})

it.each(['browser', 'server'])('ends with the check and opens the session only when asked (%s)', async (from) => {
  const { state, sent, calls } = server()
  const onClose = vi.fn()
  const { client } = renderWithQuery(<ImportModal onClose={onClose} />)
  client.setQueryData(['sessions', 6], [{ id: 1, name: 'Old', project_id: 6 }])
  // The project that is open comes first, and another one can be chosen.
  const project = screen.getByLabelText<HTMLSelectElement>('Project')
  expect(project.value).toBe('5')
  await screen.findByRole('option', { name: 'Creek' })
  await userEvent.selectOptions(project, 'Creek')
  if (from === 'browser') {
    choose(folderOf('Roof'))
    await userEvent.dblClick(button('Upload and import'))
  } else {
    await userEvent.click(button('Folder on the server'))
    await userEvent.type(screen.getByLabelText('Folder in imports/ on the server'), 'Roof')
    await userEvent.dblClick(button('Import'))
  }

  expect(await screen.findByText('12 of 75 photos. You can close this window. The import goes on.')).toBeTruthy()
  await titleFocused()
  expect(title().textContent).toBe('Reading the photos')
  const start = from === 'browser' ? '/uploads/imports/start' : '/sessions/import'
  expect(sent(start)).toMatchObject({ name: 'Roof', project_id: 6 })
  expect(calls().filter((url) => url === start)).toHaveLength(1)
  expect(useMapStore.getState().selectedSessionId).toBe(1)

  state.progress = { status: 'done', processed: 75, total: 75, skipped: 2 }
  await waitFor(() => expect(title().textContent).toBe('75 photos imported'), { timeout: 4000 })
  await titleFocused()
  expect(await screen.findByText('71 are good. 4 blurry ones are skipped, which you can change in Frames.')).toBeTruthy()
  expect(screen.getByText('2 files could not be read and are left out. The log of the session says why.')).toBeTruthy()
  expect(within(screen.getByRole('region', { name: 'Photo check' })).getByText('No problem found')).toBeTruthy()
  // Nothing here starts the same import again.
  expect(screen.getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['Close', 'Import more', 'Open this session'])

  await userEvent.click(button('Open this session'))
  expect(useMapStore.getState()).toMatchObject({ selectedSessionId: 7, requestedTab: 'overview' })
  expect(onClose).toHaveBeenCalledTimes(1)
}, 10000)

it('lists the new session at once, and begins afresh with “Import more”', async () => {
  const { state } = server({ '/projects/5/sessions': () => new Promise(() => {}) })
  state.progress = { status: 'done', processed: 75, total: 75 }
  const { client } = renderWithQuery(<ImportModal onClose={() => {}} />)
  client.setQueryData(['sessions', 5], [{ id: 1, name: 'Old', project_id: 5 }])
  choose(folderOf('Roof'))
  await userEvent.click(button('Upload and import'))
  await userEvent.click(await screen.findByRole('button', { name: 'Import more' }))
  expect((client.getQueryData(['sessions', 5]) as { id: number }[]).map((s) => s.id)).toEqual([7, 1])
  expect(title().textContent).toBe('Import')
  await titleFocused()
  expect([nameField().value, document.querySelectorAll('.fm-few').length]).toEqual(['', 0])
})

it('offers the import again after it failed, with the reason', async () => {
  const { state, calls } = server()
  renderWithQuery(<ImportModal onClose={() => {}} />)
  choose(folderOf('Roof'))
  await userEvent.click(button('Upload and import'))
  await screen.findByText(/^12 of 75 photos/)
  state.progress = { status: 'error', processed: 12, total: 75, error: 'The disk is full.' }
  expect((await screen.findByRole('alert', {}, { timeout: 4000 })).textContent).toBe('The disk is full.')
  await titleFocused()

  state.progress = { status: 'done', processed: 75, total: 75 }
  await userEvent.click(button('Upload and import'))
  expect(await screen.findByRole('button', { name: 'Open this session' })).toBeTruthy()
  expect(calls().filter((url) => url === '/uploads/imports/start')).toHaveLength(2)
})

it.each([
  [{ status: 'done', processed: 75, total: 75 }, 'The photos of Roof are imported', 'success'],
  [{ status: 'error', processed: 3, total: 75, error: 'The disk is full.' }, 'Roof: The disk is full.', 'error'],
])('goes on after the window was closed, and says how it ended', async (end, message, type) => {
  const { state } = server()
  function Harness() {
    const [open, setOpen] = useState(true)
    return open ? <ImportModal onClose={() => setOpen(false)} /> : null
  }
  renderWithQuery(<Harness />)
  choose(folderOf('Roof'))
  await userEvent.click(button('Upload and import'))
  await screen.findByText(/^12 of 75 photos/)
  await userEvent.click(screen.getByText('Close'))
  expect(screen.queryByRole('dialog')).toBeNull()

  state.progress = end
  await waitFor(() => expect(useToast.getState().toasts).toMatchObject([{ message, type }]), { timeout: 4000 })
  expect(useMapStore.getState().selectedSessionId).toBe(1)
  useToast.getState().toasts[0]!.action?.onClick()
  expect(useMapStore.getState().selectedSessionId).toBe(type === 'success' ? 7 : 1)
})

it('keeps the window open during the upload, and takes it back when it is cancelled', async () => {
  let signal: AbortSignal | null = null
  const { fetchMock, calls } = server({
    '/uploads/imports/u/chunk': (init) => {
      signal = init.signal as AbortSignal
      return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError'))))
    },
  })
  renderWithQuery(<ImportModal onClose={() => {}} />)
  choose(folderOf('Roof'))
  await userEvent.click(button('Upload and import'))
  await waitFor(() => expect(signal).not.toBeNull())
  expect(title().textContent).toBe('Uploading the photos')
  expect(screen.getByText(/^0 B of 12 B/)).toBeTruthy()
  const dialog = screen.getByRole('dialog')
  expect(fireEvent(dialog, new Event('cancel', { cancelable: true }))).toBe(false)
  expect(dialog.getAttribute('closedby')).toBe('none')
  expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()

  await userEvent.click(button('Cancel upload'))
  expect(signal!.aborted).toBe(true)
  expect((await screen.findByRole('alert')).textContent).toBe('The upload was cancelled.')
  expect(fetchMock.mock.calls.find(([url]) => url === '/uploads/imports/u/cancel')?.[1]).toMatchObject({ method: 'POST', credentials: 'include' })
  expect(calls()).not.toContain('/uploads/imports/u/complete')
  // What was chosen is still there, and the window can be closed again.
  expect(nameField().value).toBe('Roof')
  expect(fireEvent(dialog, new Event('cancel', { cancelable: true }))).toBe(true)
})

it('says that the end is not known when the server has forgotten the import', async () => {
  const { state } = server() // it keeps the progress in memory (#507)
  state.progress = { status: 'unknown', processed: 0, total: 0 }
  renderWithQuery(<ImportModal onClose={() => {}} />)
  choose(folderOf('Roof'))
  await userEvent.click(button('Upload and import'))
  expect(await screen.findByRole('heading', { name: 'It is not known how the import ended' })).toBeTruthy()
  expect(button('Open this session')).toBeTruthy()
})

it('says that the app has stopped, and goes on once it answers', async () => {
  let up = false
  server({ '/health': () => { if (!up) throw new TypeError('Failed to fetch'); return jsonResponse({ status: 'ok' }) } })
  const { client } = renderWithQuery(<ImportModal onClose={() => {}} />)
  choose(folderOf('Roof'))
  expect((await screen.findByRole('alert')).textContent).toContain('The app has stopped.')
  expect(button('Upload and import').disabled).toBe(true)
  up = true
  await client.refetchQueries({ queryKey: ['health'] })
  await waitFor(() => expect(button('Upload and import').disabled).toBe(false))
})

it.each([
  ['server', true, 'Check this'],
  ['browser', true, 'Check this'],
  ['browser', false, 'Problem found'],
] as const)('brings Overview up to date after a %s import (done on first poll: %s)', async (from, immediate, verdict) => {
  useMapStore.setState({ selectedProjectId: null, selectedSessionId: 7 })
  let complete = false
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  const good = verdict === 'Check this'
  const usable = good ? 71 : 0
  mockApi(async (url) => {
    if (url === '/uploads/imports/start') return jsonResponse({ upload_id: 'u', chunk_size: 1024 })
    if (url === '/uploads/imports/u/complete') return jsonResponse({ session: SESSION })
    if (url === '/sessions/import') return jsonResponse(SESSION)
    if (url === '/sessions') return jsonResponse([SESSION])
    if (url === '/sessions/7') return jsonResponse(complete ? { ...SESSION, photo_count: 75, usable_count: usable } : SESSION)
    if (url === '/sessions/7/progress') {
      if (immediate) await held
      return jsonResponse({ status: complete ? 'done' : 'running', processed: complete ? 75 : 12, total: 75 })
    }
    if (url === '/sessions/7/quick-report') return jsonResponse({
      ...REPORT, safe_to_reconstruct: complete && good ? 'caution' : 'no',
      total_frames: complete ? 75 : 0, usable_frames: complete ? usable : 0, gps_completeness_pct: complete ? 100 : 0,
    })
    if (asksForRuns(url) || url.startsWith('/images') || url === '/projects') return jsonResponse([])
    return jsonResponse(null)
  })
  renderWithQuery(<><OverviewTab /><ImportModal onClose={() => {}} /></>)
  if (from === 'browser') {
    choose(folderOf('Roof'))
    await userEvent.click(button('Upload and import'))
  } else {
    await userEvent.click(button('Folder on the server'))
    await userEvent.type(screen.getByLabelText('Folder in imports/ on the server'), 'card')
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Import' }))
  }
  await (immediate ? screen.findByText('No photos yet') : screen.findByText('12 of 75 so far. You can leave this page.'))
  expect(screen.queryByText('Problem found')).toBeNull()
  complete = true
  release()
  expect(await screen.findByRole('button', { name: 'Import 75 photos', hidden: true }, { timeout: 4000 })).toBeTruthy()
  // Once in the window, once behind it.
  await waitFor(() => expect(screen.getAllByText(verdict)).toHaveLength(2))
}, 10000)
