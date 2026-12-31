// level: component; area: reconstruction-splat
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ReconstructSection from '../reconstruct/ReconstructSection'
import ViewSection from '../../shared/navigation/ViewSection'
import JobsTab from '../jobs/JobsTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { viewers } from '../../test/splatLibrary'
import { useMapStore } from '../../shared/stores/mapStore'
import { formatMoment } from '../../shared/utils/day'

vi.mock('@mkkellogg/gaussian-splats-3d', async () => (await import('../../test/splatLibrary')).library)
vi.mock('../splat/teslaScene', async (original) => ({
  ...(await original<typeof import('../splat/teslaScene')>()),
  prepareSnapshotMesh: () => {}, // the stand-in viewer has no mesh
}))

const SECOND = 1_000_000
const SESSION = { id: 4, name: 'Drive', source: 'tesla', photo_count: 0, usable_count: 0, project_id: 1 }
const DRIVE = {
  digest: 'a', folder: 'RecentClips', event: '', start_time: '2026-01-02T03:00:00', minutes: 1,
  measurement_state: 'complete', window_saved: true, scene_possible: true,
}
const TIMING = {
  session_id: 4, digest: 'a', state: 'complete', error: null, job_id: 7, measurement: 'm1', duration_us: 60 * SECOND,
  max_window_us: 120 * SECOND, max_scene_us: 30 * SECOND, total_minutes: 0, offset: 0, minutes: [], cameras: ['front', 'back', 'left_repeater', 'right_repeater', 'left_pillar', 'right_pillar'], window_blocker: null, scene_blocker: null, moving_cars_blocker: null,
  window: {
    start_us: 10 * SECOND, end_us: 32 * SECOND, status: 'ready', reasons: [], holes: [],
    eligibility: [{ solver: 'visual_rig', eligible: true, reasons: [] }],
    digest: 'w', measurement_current: true, frames_stored: true,
  },
}
const scene = (id: number, over: Record<string, unknown> = {}) => ({
  id, digest: 'a', start_us: 10 * SECOND, end_us: 32 * SECOND, state: 'complete', error: null, job_id: 20 + id,
  step: null, progress_pct: 100, pictures: 1026, gaussian_count: 1000, created_at: '2026-01-02T04:00:00Z', ...over,
})
const pose = (seconds: number, x: number) => ({ t_us: seconds * SECOND, position: [x, 0, 0], forward: [1, 0, 0], up: [0, -1, 0] })
const VIEW = { background: [0.5, 0.6, 0.7], pictures_without_moving_cars: null as number | null, cameras: [pose(10, 0), pose(20, 5), pose(32, 11)] }

type Scene = ReturnType<typeof scene>
function api(start: { scenes?: Scene[]; drives?: unknown[]; blocker?: string; refuse?: string; queue?: unknown[]; running?: unknown[]; view?: unknown; cars?: number; carsBlocker?: string } = {}) {
  const state = { scenes: start.scenes ?? [] }
  const posts: string[] = []
  const asked: unknown[] = []
  mockApi((url, init) => {
    if (init.method === 'DELETE') {
      posts.push(`DELETE ${url}`)
      if (start.refuse) return jsonResponse({ detail: start.refuse }, 409)
      state.scenes = state.scenes.filter((s) => !url.endsWith(`/${s.id}`))
      return jsonResponse({ ok: true })
    }
    if (init.method === 'POST') {
      posts.push(url)
      if (url.endsWith('/scene')) {
        asked.push(JSON.parse(String(init.body)))
        if (start.refuse) return jsonResponse({ detail: start.refuse }, 409)
        const next = scene(state.scenes.length + 1, { state: 'running', step: 'following the car', progress_pct: 5 })
        state.scenes = [next, ...state.scenes]
        return jsonResponse({ scene_id: next.id, job_id: next.job_id }, 202)
      }
      state.scenes = state.scenes.map((s) => (s.state === 'running' ? { ...s, state: 'cancelled' } : s))
      return jsonResponse({ ok: true })
    }
    if (url === '/sessions/4') return jsonResponse(SESSION)
    if (url.startsWith('/sessions/4/tesla/capture')) return jsonResponse({
      inspection_state: 'complete', manifest_state: 'ready', digest: 'c', total_groups: 0, offset: 0, groups: [],
    })
    if (url === '/sessions/4/tesla/drives') return jsonResponse({ drives: start.drives ?? [DRIVE] })
    if (url.includes('/timing')) return jsonResponse({
      ...TIMING, scene_blocker: start.blocker ?? null, moving_cars_blocker: start.carsBlocker ?? null,
    })
    if (url === '/sessions/4/tesla/scenes') return jsonResponse({ scenes: state.scenes })
    if (url.endsWith('/view')) return start.view ? jsonResponse(start.view, 404) : jsonResponse({ ...VIEW, pictures_without_moving_cars: start.cars ?? null })
    if (url.startsWith('/jobs/queue?job_type=tesla_scene')) return jsonResponse(start.queue ?? [])
    if (url.startsWith('/jobs/queue?status=running')) return jsonResponse(start.running ?? [])
    if (url === '/reconstruction/7/status') return jsonResponse({ id: 7, session_id: 5 })
    if (url.startsWith('/jobs/')) return jsonResponse([])
    return jsonResponse(null)
  })
  return { state, posts, asked }
}

beforeEach(() => { viewers.length = 0; useMapStore.setState({ selectedSessionId: 4, selectedProjectId: null }) })
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useMapStore.setState({ selectedSessionId: null, requestedTab: null, teslaSceneId: null })
})

const button = (name: string) => screen.findByRole('button', { name }) as Promise<HTMLButtonElement>

// ---- Reconstruct ----

const title = () => screen.getByRole('heading', { level: 1 })
const beside = (name: string) => within(screen.getByRole('region', { name }))

it('shows the saved part as a picture, and says when and how long it is', async () => {
  api()
  renderWithQuery(<ReconstructSection />)
  await button('Build scene')
  expect(title().textContent).toBe('New scene')
  expect(screen.getByText(`22 seconds of ${formatMoment(DRIVE.start_time)}.`)).toBeTruthy()
  expect(screen.getByText('Ready for a 3D scene')).toBeTruthy()
  expect(document.querySelector<HTMLElement>('.fm-strip-part')!.style.left).toMatch(/^16\.6/)
  expect(screen.queryByRole('slider')).toBeNull() // it is chosen in Clips
  expect(document.querySelector('aside')).toBeNull() // nothing was built yet
  await userEvent.click(await button('Choose in Clips'))
  expect(useMapStore.getState().requestedTab).toBe('review')
})

it('builds a scene once per click, goes to its progress, and cancels it only after asking', async () => {
  const { posts } = api()
  renderWithQuery(<ReconstructSection />)
  await userEvent.dblClick(await button('Build scene'))
  const bar = await screen.findByRole('progressbar', { name: 'Scene 1: progress' })
  expect(bar.getAttribute('aria-valuenow')).toBe('5')
  expect(title().textContent).toBe('Scene 1')
  expect(document.activeElement).toBe(title())
  expect(beside('Steps').getAllByRole('listitem').map((li) => [li.dataset.state, li.textContent])).toEqual([
    ['done', 'Read Clips read'], ['active', 'Follow Now: following the car'], ['pending', '3Prepare Chooses the pictures and takes out moving cars'],
    ['pending', '4Train Builds the 3D scene from the pictures'], ['pending', '5View You can open the scene when it is ready'],
  ])
  expect(posts).toEqual(['/sessions/4/tesla/drives/a/scene'])
  // The form for another one is folded, and says why it has to wait.
  expect(screen.queryByRole('button', { name: /^Build/ })).toBeNull()
  await userEvent.click(screen.getByText('New scene'))
  expect((await button('Build scene')).disabled).toBe(true)
  expect(screen.getByText('Scene 1 is not finished yet.')).toBeTruthy()

  await userEvent.click(await button('Cancel build'))
  const dialog = within(screen.getByRole('alertdialog', { name: 'Cancel scene 1?' }))
  expect(posts).toHaveLength(1)
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel build' }))
  await waitFor(() => expect(title().textContent).toBe('New scene'))
  expect(posts.at(-1)).toBe('/jobs/queue/21/cancel')
  expect(beside('Scene 1').getByText('Cancelled')).toBeTruthy()
  expect((await button('Build scene')).disabled).toBe(false)
})

it('says what a waiting build waits for', async () => {
  api({
    scenes: [scene(1, { state: 'pending', progress_pct: 0 })],
    running: [{ id: 9, job_type: 'reconstruction', target_id: 7, status: 'running' }],
  })
  renderWithQuery(<ReconstructSection />)
  expect(await screen.findByText('Waits for run 7 to finish.')).toBeTruthy()
  expect(screen.queryByRole('progressbar')).toBeNull()
})

it('gives the reason of a failed build first, and keeps the finished scenes beside it', async () => {
  api({
    scenes: [scene(3, { state: 'failed', error: 'The clips moved.' }), scene(2, { digest: 'b', picture: '/scenes/2/picture' }), scene(1)],
    queue: [{ id: 22, job_type: 'tesla_scene', target_id: 4, status: 'completed', started_at: '2026-01-02T04:00:00Z', completed_at: '2026-01-02T04:18:00Z' }],
    cars: 12,
  })
  renderWithQuery(<ReconstructSection />)
  expect(await screen.findByText('The clips moved.')).toBeTruthy()
  expect(title().textContent).toBe('Scene 3')
  expect(await button('Build again')).toBeTruthy()

  const newest = beside('Scene 2')
  expect(newest.getByText(/, took 18 min$/)).toBeTruthy()
  await waitFor(() => expect(newest.getAllByRole('definition').map((n) => n.textContent)).toEqual(['1,026', '22 s', '6', 'Taken out']))
  expect(document.querySelector('aside img')!.getAttribute('src')).toContain('/scenes/2/picture')
  expect(newest.getByText('From 00:10.0 to 00:32.0 of a drive that is no longer listed.')).toBeTruthy()

  await userEvent.click(beside('All scenes').getByRole('button', { name: /Scene 1/ }))
  expect(beside('Scene 1').getByText(`From 00:10.0 to 00:32.0 of ${formatMoment(DRIVE.start_time)}.`)).toBeTruthy()
  await userEvent.click(await button('Open scene'))
  expect(useMapStore.getState()).toMatchObject({ teslaSceneId: 1, requestedTab: 'splat' })
})

it('lets one choose between drives, and builds from the chosen one', async () => {
  const { posts } = api({ drives: [DRIVE, { ...DRIVE, digest: 'b', start_time: '2026-01-03T10:30:00', minutes: 2 }] })
  renderWithQuery(<ReconstructSection />)
  await button('Build scene')
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Drive' }), 'b')
  expect(await screen.findByText(`22 seconds of ${formatMoment('2026-01-03T10:30:00')}.`)).toBeTruthy()
  await userEvent.click(await button('Build scene'))
  expect(posts).toEqual(['/sessions/4/tesla/drives/b/scene'])
})

it('leads to Clips while no part is saved', async () => {
  api({ drives: [{ ...DRIVE, window_saved: false }] })
  renderWithQuery(<ReconstructSection />)
  expect(await screen.findByRole('heading', { level: 2, name: 'No part of a drive is saved yet' })).toBeTruthy()
  expect(title().textContent).toBe('New scene')
  await userEvent.click(await button('Open Clips'))
  expect(useMapStore.getState().requestedTab).toBe('review')
})

it('says why no scene can be built when the window or computer does not allow one', async () => {
  const { posts } = api({ blocker: 'Choose a window of at most 30 seconds for a scene.' })
  renderWithQuery(<ReconstructSection />)
  const build = await button('Build scene')
  expect(build.disabled).toBe(true)
  expect(document.getElementById(build.getAttribute('aria-describedby')!)!.textContent).toBe('Choose a window of at most 30 seconds for a scene.')
  expect(screen.queryByRole('checkbox')).toBeNull() // no choice where nothing can be built
  await userEvent.click(build)
  expect(posts).toEqual([])
})

it('takes moving cars out unless told not to', async () => {
  const { asked } = api()
  renderWithQuery(<ReconstructSection />)
  const box = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Take out moving cars' })
  expect(box.checked).toBe(true)
  await userEvent.click(box)
  await userEvent.click(await button('Build scene'))
  await waitFor(() => expect(asked).toEqual([{ take_out_moving_cars: false }]))
})

it('says why moving cars cannot be taken out, and still builds', async () => {
  const { asked } = api({ carsBlocker: 'The car detector is not installed.' })
  renderWithQuery(<ReconstructSection />)
  const box = await screen.findByRole<HTMLInputElement>('checkbox', {
    name: 'Take out moving cars', description: 'The car detector is not installed.',
  })
  expect([box.checked, box.disabled]).toEqual([false, true])
  await userEvent.click(await button('Build scene'))
  await waitFor(() => expect(asked).toEqual([{ take_out_moving_cars: false }]))
})

it('shows a refusal in the server’s words', async () => {
  api({ refuse: 'There is too little free space to build a scene.' })
  renderWithQuery(<ReconstructSection />)
  await userEvent.click(await button('Build scene'))
  expect((await screen.findByRole('alert')).textContent).toMatch(/too little free space/)
})

// ---- View ----

const openView = () => renderWithQuery(<ViewSection screen="splat" onImport={() => {}} />)

it('opens the newest finished scene from the car and moves along the drive', async () => {
  api({ scenes: [scene(3, { state: 'cancelled' }), scene(2), scene(1)] })
  openView()
  const slider = (await screen.findByRole('slider', { name: 'Along the drive' })) as HTMLInputElement
  await waitFor(() => expect(slider.disabled).toBe(false))
  const viewer = viewers[0]!
  expect(viewer.url).toBe('/sessions/4/tesla/scenes/2/splat')
  expect(viewer.camera.position.toArray()).toEqual([0, 0, 0])
  expect(viewer.controls.target.toArray()).toEqual([1, 0, expect.closeTo(0)])
  expect(viewer.camera.up.toArray()).toEqual([0, -1, 0])
  const canvas = screen.getByRole('application', { name: '3D scene' })
  expect(canvas.style.background).toBe('rgb(128, 153, 179)')

  fireEvent.change(slider, { target: { value: String(15 * SECOND) } })
  expect(viewer.camera.position.toArray()).toEqual([2.5, 0, 0]) // halfway to the next pose
  expect(slider.getAttribute('aria-valuetext')).toBe('00:15.0')

  await userEvent.click(await button('From above'))
  expect(viewer.camera.position.y).toBeLessThan(-5) // up is −y
  await userEvent.click(await button('From the car'))
  expect(viewer.camera.position.toArray()).toEqual([2.5, 0, 0])
  fireEvent.keyDown(canvas, { key: '+' })
  expect(viewer.camera.position.x).toBeGreaterThan(2.5)
  await userEvent.click(await button('Reset view'))
  expect(viewer.camera.position.toArray()).toEqual([2.5, 0, 0])
})

it('puts the tools and the scene behind a button where there is little room', async () => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ width: 366, height: 700 } as DOMRect)
  api({ scenes: [scene(2), scene(1)] })
  openView()
  expect(await screen.findByRole('slider', { name: 'Along the drive' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'From above' })).toBeNull()
  const open = await button('Tools')
  await userEvent.click(open)
  const sheet = within(screen.getByRole('region', { name: 'Tools' }))
  expect(sheet.getByRole('combobox', { name: 'Scene' })).toBeTruthy()
  expect(sheet.getByRole('button', { name: 'Delete scene' })).toBeTruthy()
  await userEvent.click(sheet.getByRole('button', { name: 'From above' }))
  expect(viewers[0]!.camera.position.y).toBeLessThan(-5)
  expect(screen.queryByRole('region', { name: 'Tools' })).toBeNull() // the scene can be seen again
  expect(document.activeElement).toBe(open)
})

it.each([
  [1187, 'Moving cars taken out of 1,187 pictures'],
  [1, 'Moving cars taken out of 1 picture'],
  [0, 'No moving cars taken out'],
  [undefined, 'Moving cars not looked for'],
])('says what became of moving cars (%s)', async (cars, words) => {
  api({ scenes: [scene(1)], cars })
  openView()
  expect(await screen.findByText(words)).toBeTruthy()
})

it('switches scenes, lets go of the old one, and opens the one asked for', async () => {
  api({ scenes: [scene(2), scene(1)] })
  useMapStore.setState({ teslaSceneId: 1 })
  openView()
  const choice = (await screen.findByRole('combobox', { name: 'Scene' })) as HTMLSelectElement
  await waitFor(() => expect(viewers[0]?.url).toBe('/sessions/4/tesla/scenes/1/splat'))
  await userEvent.click(await button('From above'))
  await userEvent.selectOptions(choice, '2')
  await waitFor(() => expect(viewers[1]?.url).toBe('/sessions/4/tesla/scenes/2/splat'))
  expect(viewers[0]!.dispose).toHaveBeenCalledOnce()
  // It begins at the start again, and the arrow keys can go on through the scenes.
  await waitFor(async () => expect((await button('From the car')).getAttribute('aria-pressed')).toBe('true'))
  expect(document.activeElement).toBe(choice)
})

it.each([
  ['nothing was built', [], 'No 3D scene yet'],
  ['one is being built', [scene(1, { state: 'running', step: 'training 300/7000', progress_pct: 40.6 })], '40%, iteration 300 of 7000'],
])('says so when %s, and leads to Reconstruct', async (_name, scenes, text) => {
  api({ scenes })
  openView()
  expect(await screen.findByText(text)).toBeTruthy()
  await userEvent.click(await button('Open Reconstruct'))
  expect(useMapStore.getState().requestedTab).toBe('reconstruct')
  expect(viewers).toHaveLength(0)
})

it('says when a finished scene’s files are gone', async () => {
  api({ scenes: [scene(1)], view: { detail: 'This session has no such finished scene.' } })
  openView()
  expect((await screen.findByRole('alert')).textContent).toMatch(/no such finished scene/)
})

it('deletes the scene on show after asking, and goes back to the newest one left', async () => {
  const { posts } = api({ scenes: [scene(2), scene(1)] })
  useMapStore.setState({ teslaSceneId: 1 })
  openView()
  await waitFor(() => expect(viewers[0]?.url).toBe('/sessions/4/tesla/scenes/1/splat'))
  const trigger = await button('Delete scene')
  await userEvent.click(trigger)
  const dialog = screen.getByRole('alertdialog', { name: 'Delete scene?' })
  expect(dialog.textContent).toContain('00:10.0 to 00:32.0')
  expect(dialog.textContent).toContain('cannot be undone')
  expect(dialog.textContent).toContain('clips are not touched')
  await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(posts).toEqual([])
  expect(document.activeElement).toBe(trigger)

  await userEvent.click(trigger)
  await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete scene' }))
  await waitFor(() => expect(viewers[1]?.url).toBe('/sessions/4/tesla/scenes/2/splat'))
  expect(posts).toEqual(['DELETE /sessions/4/tesla/scenes/1'])
  expect(viewers[0]!.dispose).toHaveBeenCalledOnce()
  expect(useMapStore.getState().teslaSceneId).toBeNull()
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'Scene' })).toBeNull()
})

it('forgets a deleted last scene, so a new one with its number is read afresh', async () => {
  api({ scenes: [scene(1)] })
  const { client } = openView()
  await userEvent.click(await button('Delete scene'))
  await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete scene' }))
  expect(await screen.findByText('No 3D scene yet')).toBeTruthy()
  expect(client.getQueryData(['tesla-scene-view', 4, 1])).toBeUndefined()
})

it('keeps the scene and says why when it cannot be deleted', async () => {
  api({ scenes: [scene(1)], refuse: 'The scene’s files could not be removed.' })
  openView()
  await userEvent.click(await button('Delete scene'))
  await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete scene' }))
  expect((await screen.findByRole('alert')).textContent).toMatch(/could not be removed/)
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(screen.getByRole('application', { name: '3D scene' })).toBeTruthy()
})

// ---- Activity ----

it('lists scene builds in Activity, with the step of a running one, and cancels it', async () => {
  const entry = (id: number, status: string, over = {}) => ({
    id, job_type: 'tesla_scene', target_id: 4, status, priority: 0, error_msg: null, attempt: 1, max_attempts: 1,
    created_at: null, started_at: '2026-01-02T04:00:00Z', completed_at: '2026-01-02T04:15:20Z', remote_job_id: null, ...over,
  })
  const { posts } = api({
    scenes: [scene(1, { state: 'running', step: 'training 300/7000', progress_pct: 40.6 }), scene(0, { picture: '/scenes/0/picture' })],
    queue: [entry(21, 'running', { completed_at: null }), entry(20, 'completed'), entry(19, 'failed', { error_msg: 'The clips moved.' })],
  })
  renderWithQuery(<JobsTab />)
  expect(await screen.findByText('40%, building')).toBeTruthy()
  expect(screen.queryByText(/No run yet/)).toBeNull()
  const [running, done, gone] = screen.getAllByRole('row').slice(1)
  const [name, ...cells] = within(done!).getAllByRole('cell').map((cell) => cell.textContent)
  expect(name).toContain('Dashcam scene 0')
  expect(cells.filter((_, i) => i !== 2)).toEqual(['Complete', '1026', '15 min'])
  expect(done!.querySelector('img')!.src).toContain('/scenes/0/picture')
  expect(gone!.textContent).toMatch(/Dashcam scene .*Failed/) // a deleted scene has no number any more

  await userEvent.click(within(running!).getByRole('button'))
  expect(screen.getByText('Iteration 300 of 7000')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(posts).toEqual(['/jobs/queue/21/cancel'])
})
