// level: component; area: import
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Shell from '../../shared/navigation/Shell'
import ImportModal from '../import/ImportModal'
import ClipsTab from './ClipsTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../../shared/stores/mapStore'
import { useSettingsStore } from '../settings/settingsStore'

vi.mock('../hero/ReconstructionLogo3D', () => ({ default: () => null }))
vi.mock('../review/ReviewTab', () => ({ default: () => <h1>Review</h1> }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useMapStore.setState({ selectedSessionId: null, selectedProjectId: null, requestedTab: null })
  useSettingsStore.setState({ lastActiveTab: null })
  localStorage.clear()
  window.history.replaceState(null, '', '/')
})

const SESSION = { id: 4, name: 'Drive', source: 'tesla', photo_count: 0, usable_count: 0, project_id: 1 }

const clip = (role: string, state = 'usable', message = 'The clip can be used.') =>
  ({ clip_id: role, name: `2026-01-01_10-00-00-${role}.mp4`, role, state, message, size_bytes: 1 })

function group(minute: number) {
  const stamp = `2026-01-01T10:${String(minute).padStart(2, '0')}:00`
  return {
    folder: 'SavedClips', event: '', timestamp_text: stamp, local_time: stamp, partial: true,
    missing_roles: ['back'],
    clips: [clip('front'), clip('left_repeater', 'corrupt', 'This is not a readable MP4.')],
  }
}

function capture(over: Record<string, unknown> = {}) {
  return {
    session_id: 4, media_available: true, inspection_state: 'complete', inspection_job_id: 9,
    inspection_error: null, manifest_state: 'ready', schema_version: 1, digest: 'a', encrypted_folder: false,
    total_groups: 1, complete_groups: 0, incomplete_groups: 1, offset: 0, groups: [group(0)],
    quarantine: [], frame_tables_stored: true, ...over,
  }
}

interface Fake {
  roots?: string[]
  /** Answers for a step, used up one by one before it succeeds. */
  fail?: Partial<Record<'select' | 'create' | 'inspect', string[]>>
  capture?: (url: string) => unknown
  /** What session 4 is, when it is not a Tesla one. */
  session?: object
  /** Holds the answer to the inspection request back. */
  beforeInspect?: () => Promise<unknown>
}

function api({ roots = ['/media/one', '/media/two'], fail = {}, capture: found = () => capture(), session = SESSION, beforeInspect }: Fake = {}) {
  let created = false
  const posts: { url: string; body: unknown }[] = []
  const gets: string[] = []
  const refused = (step: 'select' | 'create' | 'inspect') => {
    const detail = fail[step]?.shift()
    return detail === undefined ? null : jsonResponse({ detail }, 422)
  }
  mockApi(async (url, init) => {
    if (init.method === 'POST') {
      posts.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined })
      if (url.endsWith('/tesla/inspect')) await beforeInspect?.()
      if (url === '/tesla/selections') return refused('select') ?? jsonResponse({ selection_id: 's1', expires_in_s: 900 })
      if (url === '/sessions/tesla') {
        const no = refused('create')
        if (no) return no
        created = true
        return jsonResponse(SESSION)
      }
      if (url.endsWith('/tesla/inspect')) return refused('inspect') ?? jsonResponse({ job_id: 9 }, 202)
      return jsonResponse({ ok: true })
    }
    gets.push(url)
    if (url === '/settings') return jsonResponse({ tesla: { media_roots: roots } })
    if (url === '/health') return jsonResponse({})
    if (url === '/sessions/4') return jsonResponse(session)
    if (url.startsWith('/sessions/4/tesla/capture')) return jsonResponse(await found(url))
    if (url.endsWith('/sessions')) return jsonResponse(created ? [SESSION] : [])
    if (url === '/projects') return jsonResponse([{ id: 1, name: 'P' }])
    if (url === '/jobs/') return jsonResponse([])
    return jsonResponse(null)
  })
  return { posts, gets, urls: () => posts.map((p) => p.url) }
}

async function openTeslaForm() {
  await userEvent.click(screen.getByRole('radio', { name: 'Tesla Dashcam' }))
  return screen.getByRole('form', { name: 'Tesla Dashcam recordings' })
}

async function fill(form: HTMLElement) {
  const view = within(form)
  await waitFor(() => expect((view.getByLabelText('Folder') as HTMLInputElement).value).toBe('/media/one'))
  await userEvent.type(view.getByLabelText('Session name'), 'Drive')
  return view
}

it('chooses, creates and inspects in that order, then opens Clips', async () => {
  const { posts, urls } = api()
  renderWithQuery(<Shell />)
  await userEvent.click((await screen.findAllByRole('button', { name: /import/i }))[0]!)
  const view = await fill(await openTeslaForm())
  await userEvent.click(view.getByRole('button', { name: 'Create and inspect' }))

  expect(await screen.findByRole('heading', { level: 1, name: 'Clips' })).toBeTruthy()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(urls()).toEqual(['/tesla/selections', '/sessions/tesla', '/sessions/4/tesla/inspect'])
  expect(posts[0]!.body).toEqual({ folder: '/media/one' })
  expect(window.location.href).not.toContain('media')
  expect(JSON.stringify(localStorage)).not.toContain('media')
})

it.each(['answered before', 'still open when'])('follows the inspection although an earlier question was %s it started', async (when) => {
  const early = capture({ inspection_state: 'not_inspected', manifest_state: 'none', total_groups: 0, groups: [] })
  let asked = () => {}
  const question = new Promise<void>((resolve) => { asked = resolve })
  let answerLate = () => {}
  let first = true
  api({
    beforeInspect: () => question,
    capture: async () => {
      if (!first) return capture()
      first = false
      asked()
      if (when === 'still open when') await new Promise<void>((resolve) => { answerLate = resolve })
      return early
    },
  })
  useMapStore.setState({ requestedTab: 'review' })
  const { client } = renderWithQuery(<Shell />)
  client.setDefaultOptions({ queries: { retry: false, staleTime: 30_000 } })
  await userEvent.click((await screen.findAllByRole('button', { name: /import/i }))[0]!)
  const view = await fill(await openTeslaForm())
  await userEvent.click(view.getByRole('button', { name: 'Create and inspect' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  answerLate()

  expect(await screen.findByText('The inspection is done.')).toBeTruthy()
})

it('offers every allowed folder and sends several locations as files', async () => {
  const { posts } = api()
  renderWithQuery(<ImportModal open onClose={() => {}} />)
  const form = await openTeslaForm()
  const view = await fill(form)
  const list = view.getByLabelText('Folder').getAttribute('list')!
  expect([...document.getElementById(list)!.querySelectorAll('option')].map((o) => o.value))
    .toEqual(['/media/one', '/media/two'])
  await userEvent.click(view.getByText('Choose single files instead'))
  fireEvent.change(view.getByLabelText('File locations, one per line'), {
    target: { value: '/media/one/a.mp4\n\n"/media/one/b.mp4"\n' },
  })
  await userEvent.click(view.getByRole('button', { name: 'Create and inspect' }))
  await waitFor(() => expect(posts[0]!.body).toEqual({ files: ['/media/one/a.mp4', '/media/one/b.mp4'] }))
})

it('keeps what was typed when the source is switched, and forgets the location on close', async () => {
  api()
  const view = renderWithQuery(<ImportModal open onClose={() => {}} />)
  // The dialog focuses its first field shortly after opening.
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Session name')))
  await userEvent.type(screen.getByLabelText('Session name'), 'Field')
  let form = await openTeslaForm()
  const folder = () => within(form).getByLabelText('Folder') as HTMLInputElement
  await waitFor(() => expect(folder().value).toBe('/media/one'))
  expect((within(form).getByLabelText('Session name') as HTMLInputElement).value).toBe('Field')
  await userEvent.clear(folder())
  await userEvent.type(folder(), '/media/one/TeslaCam')
  await userEvent.click(screen.getByRole('radio', { name: 'Drone' }))
  await userEvent.click(screen.getByRole('button', { name: 'Server path' }))
  await userEvent.type(screen.getByLabelText('Path inside imports/ folder'), 'survey')
  form = await openTeslaForm()
  expect(folder().value).toBe('/media/one/TeslaCam')
  await userEvent.click(screen.getByRole('radio', { name: 'Drone' }))
  expect((screen.getByLabelText('Path inside imports/ folder') as HTMLInputElement).value).toBe('survey')

  await userEvent.click(screen.getByRole('button', { name: 'Close' }))
  view.rerender(<></>)
  view.unmount()
  renderWithQuery(<ImportModal open onClose={() => {}} />)
  form = await openTeslaForm()
  await waitFor(() => expect(folder().value).toBe('/media/one'))
})

it('says what to add to config.yaml when no folder is allowed', async () => {
  api({ roots: [] })
  renderWithQuery(<ImportModal open onClose={() => {}} />)
  const view = within(await openTeslaForm())
  expect(await view.findByText(/Add tesla\.media_roots to config\.yaml/)).toBeTruthy()
  expect((view.getByRole('button', { name: 'Create and inspect' }) as HTMLButtonElement).disabled).toBe(true)
})

it('creates one session for a double click', async () => {
  const { urls } = api()
  renderWithQuery(<ImportModal open onClose={() => {}} />)
  const view = await fill(await openTeslaForm())
  await userEvent.dblClick(view.getByRole('button', { name: 'Create and inspect' }))
  await waitFor(() => expect(urls()).toContain('/sessions/4/tesla/inspect'))
  expect(urls().filter((u) => u === '/sessions/tesla')).toHaveLength(1)
})

it.each([
  ['select', 'Could not use that location', ['/tesla/selections']],
  ['create', 'Could not create the session', ['/tesla/selections', '/sessions/tesla']],
] as const)('names a failed %s step and tries again', async (step, said, first) => {
  const { urls } = api({ fail: { [step]: ['No good.'] } })
  renderWithQuery(<ImportModal open onClose={() => {}} />)
  const view = await fill(await openTeslaForm())
  await userEvent.click(view.getByRole('button', { name: 'Create and inspect' }))
  expect((await view.findByRole('alert')).textContent).toBe(`${said}: No good.`)
  expect(urls()).toEqual(first)
  await userEvent.click(view.getByRole('button', { name: 'Create and inspect' }))
  await waitFor(() => expect(useMapStore.getState().requestedTab).toBe('review'))
  expect(urls().filter((u) => u === '/sessions/tesla').length).toBe(step === 'create' ? 2 : 1)
})

it('retries only the inspection once the session exists', async () => {
  const { urls } = api({ fail: { inspect: ['Busy.'] } })
  renderWithQuery(<ImportModal open onClose={() => {}} />)
  const view = await fill(await openTeslaForm())
  await userEvent.click(view.getByRole('button', { name: 'Create and inspect' }))
  expect((await view.findByRole('alert')).textContent).toBe('The session was created, but the inspection did not start: Busy.')
  expect(useMapStore.getState().selectedSessionId).toBe(4)
  await userEvent.click(view.getByRole('button', { name: 'Try the inspection again' }))
  await waitFor(() => expect(useMapStore.getState().requestedTab).toBe('review'))
  expect(urls()).toEqual(['/tesla/selections', '/sessions/tesla', '/sessions/4/tesla/inspect', '/sessions/4/tesla/inspect'])
})

it('leaves DJI import, GPS Sync and Plan to a drone session', async () => {
  window.history.replaceState(null, '', '/?view=frames&session=4&project=1')
  api({ session: { ...SESSION, source: 'drone', photo_count: 3, usable_count: 3 } })
  renderWithQuery(<Shell />)
  const views = await screen.findByRole('group', { name: 'Frames views' })
  expect(within(views).getAllByRole('button').map((b) => b.textContent)).toEqual(['Review', 'GPS Sync'])
  expect(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Plan' })).toBeTruthy()
  await userEvent.click(screen.getAllByRole('button', { name: /import/i })[0]!)
  expect((screen.getByRole('radio', { name: 'Drone' }) as HTMLInputElement).checked).toBe(true)
  expect(screen.getByRole('button', { name: 'Server path' })).toBeTruthy()
})

// ---- Clips ----

function clips(found?: Fake['capture']) {
  const calls = api({ capture: found })
  useMapStore.setState({ selectedSessionId: 4, selectedProjectId: 1 })
  renderWithQuery(<ClipsTab />)
  return calls
}

it('shows a cell per camera in words, with the reason behind a problem', async () => {
  clips(() => capture({ quarantine: [{ clip_id: 'q', name: 'notes.mp4', reason: 'unrecognised_name', message: 'Not a TeslaCam name.' }], encrypted_folder: true }))
  const table = await screen.findByRole('table', { name: 'Cameras by minute' })
  expect(within(table).getAllByRole('columnheader').map((c) => c.textContent))
    .toEqual(['Time', 'Front', 'Back', 'Left repeater', 'Right repeater', 'Left pillar', 'Right pillar'])
  const row = within(table).getAllByRole('row')[1]!
  expect(within(row).getAllByRole('cell').map((c) => c.querySelector('summary')?.textContent ?? c.textContent))
    .toEqual(['✓ Usable', '✕ Missing', '! Not readable', '– Not recorded', '– Not recorded', '– Not recorded'])
  // A native disclosure: Tab reaches it, and Enter or a tap opens it.
  const problem = within(row).getByText('Not readable', { exact: false })
  expect(problem.closest('summary')).toBeTruthy()
  await userEvent.click(problem)
  expect(problem.closest('details')!.open).toBe(true)
  expect(within(row).getByText(/This is not a readable MP4\./)).toBeTruthy()
  expect(screen.getByText('notes.mp4')).toBeTruthy()
  expect(screen.getByText('Not a TeslaCam name.')).toBeTruthy()
  expect(screen.getByText(/encrypted folder/i)).toBeTruthy()
  expect(screen.getByText(/does not say whether this computer can build a scene/)).toBeTruthy()
})

it('shows more minutes a page at a time', async () => {
  const { gets } = clips((url) => {
    const offset = Number(new URL(url, 'http://x').searchParams.get('offset'))
    return capture({ total_groups: 51, offset, groups: offset ? [group(50)] : Array.from({ length: 50 }, (_, i) => group(i)) })
  })
  const table = await screen.findByRole('table', { name: 'Cameras by minute' })
  expect(within(table).getAllByRole('row')).toHaveLength(51)
  await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
  await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(52))
  expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
  expect(gets).toContain('/sessions/4/tesla/capture?offset=50&limit=50')
})

it('cancels a running inspection and offers to start again', async () => {
  let state = 'running'
  const { urls } = clips(() => capture({ inspection_state: state, manifest_state: 'none', groups: [], total_groups: 0, incomplete_groups: 0 }))
  const cancel = await screen.findByRole('button', { name: 'Cancel inspection' })
  expect(screen.getByRole('progressbar', { name: 'Inspection progress' })).toBeTruthy()
  state = 'cancelled'
  await userEvent.click(cancel)
  expect(await screen.findByText('The inspection was cancelled.')).toBeTruthy()
  expect(urls()).toEqual(['/jobs/queue/9/cancel'])
  await userEvent.click(screen.getByRole('button', { name: 'Inspect again' }))
  expect(urls()).toContain('/sessions/4/tesla/inspect')
})

it('starts one inspection for a double click, and does not cancel it', async () => {
  let state = 'complete'
  const { urls } = clips(() => capture({ inspection_state: state }))
  const again = await screen.findByRole('button', { name: 'Inspect again' })
  state = 'running'
  await userEvent.click(again)
  // The second click of the pair lands on the button that took its place.
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel inspection' }), { detail: 2 })
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(urls()).toEqual(['/sessions/4/tesla/inspect'])
})

it('keeps the stored result while the drive is away, and looks again on focus', async () => {
  let connected = false
  clips(() => capture({ media_available: connected }))
  expect(await screen.findByText(/drive or folder with these recordings is not connected/)).toBeTruthy()
  expect(screen.getByRole('table', { name: 'Cameras by minute' })).toBeTruthy()
  const again = () => screen.getByRole('button', { name: 'Inspect again' }) as HTMLButtonElement
  expect(again().disabled).toBe(true)
  connected = true
  fireEvent.focus(window)
  await waitFor(() => expect(again().disabled).toBe(false))
})

it('says why a stored result has to be inspected again', async () => {
  clips(() => capture({ manifest_state: 'inspect_again', groups: [], total_groups: 0, incomplete_groups: 0 }))
  expect(await screen.findByText(/stored by another version of the app/)).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Inspect again' })).toBeTruthy()
  expect(screen.queryByRole('table')).toBeNull()
})

// ---- nothing asks for what a Tesla session does not have ----

const REFUSED = /coverage|quick-report|preflight|frame-selection|images|footprints|defects|flight-entries|survey-report|webodm/

it.each(['overview', 'overview&panel=session-log', 'frames', 'reconstruct', 'view', 'export', 'activity', 'projects'])(
  'asks for nothing a Tesla session does not have on %s',
  async (view) => {
    window.history.replaceState(null, '', `/?view=${view}&session=4&project=1`)
    const { gets } = api()
    renderWithQuery(<Shell />)
    await screen.findAllByRole('heading', { level: 1 })
    await waitFor(() => expect(gets).toContain('/sessions/4'))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(gets.filter((url) => REFUSED.test(url))).toEqual([])
  },
)
