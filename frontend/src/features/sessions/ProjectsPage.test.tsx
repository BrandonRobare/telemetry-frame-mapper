// level: component; area: ingest-import
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import ProjectsPage from './ProjectsPage'
import { useSelection } from '../../shared/navigation/useSelection'
import { useToast } from '../../shared/hooks/useToast'
import { type ProjectScope, useMapStore } from '../../shared/stores/mapStore'
import type { ListedSession } from '../../types/api'
import '../../test/dialog'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { listed } from '../../test/sessions'

const { setState, getState } = useMapStore

beforeEach(() => { useToast.setState({ toasts: [] }) })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  setState({ selectedProjectId: null, selectedSessionId: null, requestedTab: null })
})

const BRIDGE = listed(4, 'Bridge', { tags: ['roof'], taken_at: '2026-10-14T09:00:00', state: 'ready', picture: '/reconstruction/7/thumbnail' })
const QUARRY = listed(3, 'Quarry', { photo_count: 1, picture: '/images/9/thumb' })
const DAM = listed(9, 'Dam', { project_id: 2, source: 'tesla', photo_count: 0, state: 'failed' })

/** Projects North (1) and South (2). Their sessions really change when a bulk request asks for it. */
function api(sessions: ListedSession[], more: (url: string) => Response | undefined = () => undefined) {
  let all = sessions
  return mockApi((url, init) => {
    const answer = more(url)
    if (answer) return answer
    if (url === '/projects') return jsonResponse([{ id: 1, name: 'North' }, { id: 2, name: 'South' }])
    if (url === '/sessions') return jsonResponse(all)
    if (url === '/sessions/bulk') {
      const body = JSON.parse(String(init.body)) as { operation: string; session_ids: number[]; project_id?: number }
      const asked = (s: ListedSession) => body.session_ids.includes(s.id)
      all = body.operation === 'delete' ? all.filter((s) => !asked(s))
        : all.map((s) => (asked(s) ? { ...s, project_id: body.project_id } : s))
      return jsonResponse({ operation: body.operation, outcomes: body.session_ids.map((id) => ({ session_id: id, ok: true })) })
    }
    const project = /^\/projects\/(\d)\/sessions$/.exec(url)
    if (project) return jsonResponse(all.filter((s) => s.project_id === Number(project[1])))
    const one = all.find((s) => url === `/sessions/${s.id}`)
    return one ? jsonResponse(one) : jsonResponse({ detail: 'Session not found' }, 404)
  })
}

/** The page beside the app's one rule for what is selected, as the app runs it. */
function Page({ onImport = () => {} }: { onImport?: () => void }) {
  useSelection()
  return <ProjectsPage onImport={onImport} />
}

function show(project: ProjectScope, session: number | null, onImport?: () => void) {
  setState({ selectedProjectId: project, selectedSessionId: session })
  return renderWithQuery(<Page onImport={onImport} />)
}

it('starts in the search field for someone who came to search', async () => {
  api([BRIDGE])
  setState({ searching: true })
  show(1, 4)
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search sessions' })))
  expect(getState().searching).toBe(false)
})

const card = (name: string) => screen.findByRole('button', { name: new RegExp(`^${name}`) })
const cards = () => screen.queryAllByRole('listitem').map((li) => li.querySelector('strong')?.textContent)
const search = () => screen.getByRole('searchbox', { name: 'Search sessions' })

it('shows each session with its picture, state, day, photos and tags', async () => {
  api([BRIDGE, QUARRY, DAM])
  const { container } = show('all', 4)
  const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
  expect((await card('Bridge')).textContent).toBe(`BridgeScene ready${day('2026-10-14T09:00:00')}, 4 photos, #roof`)
  expect((await card('Quarry')).textContent).toBe(`QuarryNo run yet${day('2026-09-01T10:00:00')}, 1 photo`)
  expect((await card('Dam')).textContent).toBe(`DamLast run failed${day('2026-09-01T10:00:00')}, Tesla Dashcam`)
  expect([...container.querySelectorAll('img')].map((img) => new URL(img.src).pathname)).toEqual([
    expect.stringMatching(/\/reconstruction\/7\/thumbnail$/), expect.stringMatching(/\/images\/9\/thumb$/),
  ])
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Projects')
})

it('marks the open session and opens another one on its Overview', async () => {
  api([BRIDGE, QUARRY])
  show(1, 4)
  expect((await card('Bridge')).getAttribute('aria-current')).toBe('true')
  expect((await card('Bridge')).querySelector('.fm-marked')).toBeTruthy()
  expect((await card('Quarry')).querySelector('.fm-marked')).toBeNull()

  await userEvent.click(await card('Quarry'))
  expect(getState()).toMatchObject({ selectedSessionId: 3, requestedTab: 'overview' })
})

it('narrows the list by project, kind and tag without changing the open session', async () => {
  api([BRIDGE, QUARRY, DAM])
  show('all', 3)
  await card('Dam')
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Tag' }), '#roof')
  expect(cards()).toEqual(['Bridge'])
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Tag' }), 'All tags')
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Kind' }), 'Tesla Dashcam')
  expect(cards()).toEqual(['Dam'])
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Tag' }), '#roof')
  expect(cards()).toEqual([])
  await userEvent.click(screen.getByRole('button', { name: 'Show all sessions' }))
  await userEvent.click(screen.getByRole('button', { name: 'North 2' }))
  expect(cards()).toEqual(['Bridge', 'Quarry'])
  expect(getState().selectedSessionId).toBe(3)
})

it('searches sessions, log and defects at once and says where the words were found', async () => {
  const asked = api([BRIDGE, QUARRY, DAM], (url) => (url.startsWith('/sessions/search') ? jsonResponse([
    { id: 3, name: 'Quarry', project_id: 1, matches: [{ source: 'defect', snippet: 'crack high East wall' }] },
    { id: 9, name: 'Dam', project_id: 2, matches: [{ source: 'log', snippet: 'crack seen' }] },
  ]) : undefined))
  show(1, 4)
  await card('Bridge')
  await userEvent.type(search(), 'c')
  expect(cards()).toEqual(['Bridge', 'Quarry'])
  await userEvent.type(search(), 'rack')
  await waitFor(() => expect(cards()).toEqual(['Quarry']))
  expect(screen.getByText('Defect: crack high East wall')).toBeTruthy()
  expect(asked.mock.calls.map(([url]) => url)).toContain('/sessions/search?q=crack&limit=1000')
})

it('says how many sessions of other projects match when none does here', async () => {
  api([BRIDGE, DAM], (url) => (url.startsWith('/sessions/search')
    ? jsonResponse(url.includes('q=dam&') ? [{ id: 9, name: 'Dam', project_id: 2, matches: [{ source: 'session', snippet: '' }] }] : [])
    : undefined))
  show(1, 4)
  await card('Bridge')
  await userEvent.type(search(), 'dam')
  await screen.findByRole('heading', { name: 'No session in North matches “dam”' })
  expect(screen.getByText('1 session in another project does.')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Search all projects' }))
  expect(cards()).toEqual(['Dam'])

  await userEvent.type(search(), 'xyz')
  await screen.findByRole('heading', { name: 'No session matches “damxyz”' })
  await userEvent.click(screen.getByRole('button', { name: 'Show all sessions' }))
  expect(cards()).toEqual(['Bridge', 'Dam'])
})

it('says when the search failed, and shows the sessions all the same', async () => {
  api([BRIDGE], (url) => (url.startsWith('/sessions/search') ? jsonResponse({ detail: 'no index' }, 500) : undefined))
  show(1, 4)
  await card('Bridge')
  await userEvent.type(search(), 'dam')
  expect(await screen.findByText(/Could not load the search results/)).toBeTruthy()
  expect(cards()).toEqual(['Bridge'])
})

/** Opens the window for one session from its own button. */
async function change(name: string) {
  await userEvent.click(await screen.findByRole('button', { name: `Change ${name}` }))
}
async function moveTo(project: string) {
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Project' }), project)
  await userEvent.click(screen.getByRole('button', { name: 'Move' }))
}
async function remove() {
  await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
  await userEvent.type(screen.getByRole('textbox', { name: 'Type DELETE to go on' }), 'DELETE{Enter}')
}

it('changes only the ticked sessions that are shown', async () => {
  api([BRIDGE, QUARRY, DAM])
  show('all', 4)
  await card('Bridge')
  await userEvent.click(screen.getByRole('button', { name: 'Select' }))
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Change' }).disabled).toBe(true)
  await userEvent.click(screen.getByRole('checkbox', { name: /^Quarry/ }))
  await userEvent.click(screen.getByRole('checkbox', { name: /^Dam/ }))
  expect(screen.getByText('2 selected')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'North 2' }))
  expect(screen.getByText('1 selected')).toBeTruthy()

  await userEvent.click(screen.getByRole('button', { name: 'Change' }))
  await moveTo('South')
  await waitFor(() => expect(cards()).toEqual(['Bridge']))
  expect(useToast.getState().toasts.map((t) => t.message)).toEqual(['Quarry moved to South'])
  // The hidden tick is still there, and only that one.
  await userEvent.click(screen.getByRole('button', { name: 'All projects 3' }))
  expect(screen.getAllByRole('checkbox', { checked: true }).map((box) => box.closest('label')?.querySelector('strong')?.textContent)).toEqual(['Dam'])
  await userEvent.click(screen.getByRole('button', { name: 'Select all' }))
  expect(screen.getByText('3 selected')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Select none' }))
  await userEvent.click(screen.getByRole('button', { name: 'Done' }))
  expect(screen.queryByRole('checkbox')).toBeNull()
})

it('stays in the project when the open session is moved to another one', async () => {
  const seen = new Set<ProjectScope>()
  api([BRIDGE, QUARRY, DAM])
  show(1, 4)
  const stop = useMapStore.subscribe((s) => { seen.add(s.selectedProjectId) })
  await change('Bridge')
  await moveTo('South')
  await waitFor(() => expect(cards()).toEqual(['Quarry']))
  await waitFor(() => expect(getState().selectedSessionId).toBe(3))
  stop()
  expect(seen).toEqual(new Set([1]))
})

it('keeps the open session when it is moved to the project it is in', async () => {
  api([BRIDGE, QUARRY])
  show(1, 3)
  await change('Quarry')
  await moveTo('North')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(getState()).toMatchObject({ selectedProjectId: 1, selectedSessionId: 3 })
})

it('picks another session after the open one is deleted, and never the deleted one', async () => {
  const picked: (number | null)[] = []
  api([BRIDGE, QUARRY])
  show(1, 4)
  await change('Bridge')
  const stop = useMapStore.subscribe((s) => { picked.push(s.selectedSessionId) })
  await remove()
  await waitFor(() => expect(getState().selectedSessionId).toBe(3))
  stop()
  expect(picked).not.toContain(4)
  expect(cards()).toEqual(['Quarry'])
})

it('follows the last session without a project into its project', async () => {
  api([listed(8, 'Flight 8', { project_id: null }), BRIDGE])
  show('none', 8)
  await change('Flight 8')
  await moveTo('North')
  await waitFor(() => expect(getState()).toMatchObject({ selectedProjectId: 1, selectedSessionId: 8 }))
  await waitFor(() => expect(cards()).toEqual(['Flight 8', 'Bridge']))
})

it('stays in No project while it still has sessions', async () => {
  api([listed(8, 'Flight 8', { project_id: null }), listed(7, 'Flight 7', { project_id: null })])
  show('none', 8)
  await change('Flight 8')
  await moveTo('North')
  await waitFor(() => expect(getState()).toMatchObject({ selectedProjectId: 'none', selectedSessionId: 7 }))
  expect(cards()).toEqual(['Flight 7'])
})

it('returns to a project after the last session without one is deleted', async () => {
  api([listed(8, 'Flight 8', { project_id: null }), BRIDGE])
  show('none', 8)
  await change('Flight 8')
  await remove()
  await waitFor(() => expect(getState()).toMatchObject({ selectedProjectId: 1, selectedSessionId: 4 }))
})

it('keeps earlier imports in reach after a first project is made', async () => {
  const project = { id: 1, name: 'North' }
  let made = false
  mockApi((url, init) => {
    if (url === '/projects/' && init.method === 'POST') {
      made = true
      return jsonResponse(project)
    }
    if (url === '/projects') return jsonResponse(made ? [project] : [])
    if (url === '/sessions') return jsonResponse([listed(8, 'First flight', { project_id: null })])
    if (url === '/projects/1/sessions') return jsonResponse([])
    throw new Error(`Unexpected request: ${url}`)
  })
  show(null, null)
  await card('First flight')
  await userEvent.click(screen.getByRole('button', { name: 'New project' }))
  await userEvent.type(screen.getByLabelText('New project name'), 'North{Enter}')
  await screen.findByRole('heading', { name: 'No sessions in North yet' })
  await userEvent.click(screen.getByRole('button', { name: 'No project 1' }))
  await card('First flight')
  await userEvent.click(screen.getByRole('button', { name: 'All projects 1' }))
  await card('First flight')
  await waitFor(() => expect(getState()).toMatchObject({ selectedProjectId: 'all', selectedSessionId: 8 }))
})

it('asks for the list again each time it opens, and while a run goes on', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  let sessions = [listed(4, 'Bridge', { state: 'running' })]
  const requests = mockApi((url) => jsonResponse(url === '/projects' ? [] : sessions))
  const asked = () => requests.mock.calls.filter(([url]) => url === '/sessions').length
  const { rerender, client } = renderWithQuery(<ProjectsPage onImport={() => {}} />)
  await screen.findByText('Running')
  expect(asked()).toBe(1)
  sessions = [listed(4, 'Bridge', { state: 'ready' })]
  await vi.advanceTimersByTimeAsync(5000)
  await screen.findByText('Scene ready')
  await vi.advanceTimersByTimeAsync(20_000)
  expect(asked()).toBe(2)
  rerender(<QueryClientProvider client={client}><ProjectsPage key="again" onImport={() => {}} /></QueryClientProvider>)
  await waitFor(() => expect(asked()).toBe(3))
  vi.useRealTimers()
})

it('offers Import where there is nothing yet', async () => {
  const onImport = vi.fn()
  api([])
  show(null, null, onImport)
  await screen.findByRole('heading', { name: 'No sessions yet' })
  expect(screen.queryByRole('searchbox')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Import' }))
  expect(onImport).toHaveBeenCalledTimes(1)

  cleanup()
  api([BRIDGE])
  show(2, null, onImport)
  await screen.findByRole('heading', { name: 'No sessions in South yet' })
  await userEvent.click(screen.getByRole('button', { name: 'Import' }))
  expect(onImport).toHaveBeenCalledTimes(2)
})

it('shows grey cards while it loads, and an error in place of an empty list', async () => {
  let answer: (value: Response) => void = () => {}
  mockApi((url) => (url === '/projects' ? jsonResponse([]) : new Promise<Response>((resolve) => { answer = resolve })))
  renderWithQuery(<ProjectsPage onImport={() => {}} />)
  const loading = screen.getByRole('status')
  expect(within(loading).getByText('Loading the sessions')).toBeTruthy()
  await waitFor(() => expect(within(loading).getAllByRole('listitem')).toHaveLength(6))
  // This status is not tried again.
  answer(jsonResponse({ detail: 'broken' }, 404))
  expect(await screen.findByText(/Could not load the sessions/)).toBeTruthy()
  expect(screen.queryByText('No sessions yet')).toBeNull()
})

it('leads to Compare', async () => {
  api([BRIDGE])
  show(1, 4)
  await card('Bridge')
  await userEvent.click(screen.getByRole('button', { name: 'Compare' }))
  expect(getState().requestedTab).toBe('compare')
})
