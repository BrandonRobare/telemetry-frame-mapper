// level: component; area: ingest-import
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ClipsTab from './ClipsTab'
import { ROLES } from './useTeslaCapture'
import ReconstructSection from '../reconstruct/ReconstructSection'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../../shared/stores/mapStore'

// jsdom has no addresses for pictures in memory.
beforeEach(() => {
  let n = 0
  URL.createObjectURL = vi.fn(() => `blob:${++n}`)
  URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useMapStore.setState({ selectedSessionId: null, selectedProjectId: null, requestedTab: null })
})

const SESSION = { id: 4, name: 'Drive', source: 'tesla', photo_count: 0, usable_count: 0, project_id: 1 }
const SECOND = 1_000_000

const drive = (digest: string, over: Record<string, unknown> = {}) => ({
  digest, folder: 'RecentClips', event: '', start_time: '2026-01-02T03:00:00', minutes: 3,
  measurement_state: 'not_measured', window_saved: false, scene_possible: false, ...over,
})

const camera = (role: string, over: Record<string, unknown> = {}) => ({
  role, clip_id: role, offset_us: role === 'front' ? 0 : 410_000, method: 'sequence', residual_us: 0, drift_us: 0,
  counter_difference: 0, dropped_frames: 0, telemetry: { usable: 90 }, position_present: true,
  reason: null, reason_message: null,
  estimates: [{ method: 'clip_end', offset_us: 400_000, spread_us: 30_000, residual_us: -10_000, used: false, reason: 'not used' }],
  ...over,
})

const lost = {
  offset_us: null, method: null, reason: 'not_enough_evidence',
  reason_message: 'Too little agrees to line up every camera.', telemetry: {}, position_present: false, dropped_frames: null,
}

const MINUTES = [
  { index: 0, start_us: 0, end_us: 60 * SECOND, placement: 'first', cameras: [camera('front'), camera('back', { dropped_frames: 3 })] },
  { index: 1, start_us: 60 * SECOND, end_us: 120 * SECOND, placement: 'counter', cameras: [camera('front'), camera('back', lost)] },
  { index: 2, start_us: 150 * SECOND, end_us: 210 * SECOND, placement: 'filename', cameras: [camera('front')] },
]

const saved = (over: Record<string, unknown> = {}) => ({
  start_us: 10 * SECOND, end_us: 70 * SECOND, status: 'ready', reasons: [],
  holes: [{ role: 'front', holes: [] }, { role: 'back', holes: [] }],
  eligibility: [
    { solver: 'visual_rig', eligible: true, reasons: [] },
  ],
  digest: 'w', measurement_current: true, frames_stored: true, ...over,
})

function timing(digest: string, over: Record<string, unknown> = {}) {
  return {
    session_id: 4, digest, state: 'complete', error: null, job_id: 7, measurement: 'm1', duration_us: 210 * SECOND,
    max_window_us: 120 * SECOND, max_scene_us: 20 * SECOND, total_minutes: 3, offset: 0, minutes: MINUTES, window: null,
    cameras: ROLES.map(([role]) => role), window_blocker: 'Save a time window of this drive first.', ...over,
  }
}

const unmeasured = (digest: string, over: Record<string, unknown> = {}) =>
  timing(digest, { state: 'not_measured', job_id: null, measurement: null, total_minutes: 0, minutes: [], ...over })

/** A server that keeps what the screen does to it. */
function api(start: { drives?: unknown[]; timings?: Record<string, unknown>; capture?: Record<string, unknown>; blocker?: string; picture?: (url: URL) => Response | Promise<Response> } = {}) {
  const state = {
    drives: (start.drives ?? [drive('a')]) as ReturnType<typeof drive>[],
    timings: (start.timings ?? { a: unmeasured('a') }) as Record<string, ReturnType<typeof timing>>,
    /** The next save is refused because the drive was measured again. */
    stale: false,
  }
  const posts: string[] = []
  const gets: string[] = []
  const pictures: string[] = []
  const saves: { start_us: number; end_us: number; measurement: string }[] = []
  mockApi(async (url, init) => {
    const digest = /drives\/(\w+)\//.exec(url)?.[1] ?? ''
    if (init.method === 'POST') {
      posts.push(url)
      if (url.endsWith('/timing')) {
        state.timings[digest] = { ...state.timings[digest]!, state: 'running', job_id: 7, error: null }
        state.drives = state.drives.map((d) => (d.digest === digest ? { ...d, measurement_state: 'running' } : d))
        return jsonResponse({ job_id: 7 }, 202)
      }
      for (const [key, t] of Object.entries(state.timings)) {
        if (t.state === 'running') state.timings[key] = { ...t, state: 'cancelled' }
      }
      state.drives = state.drives.map((d) => (d.measurement_state === 'running' ? { ...d, measurement_state: 'cancelled' } : d))
      return jsonResponse({ ok: true })
    }
    if (init.method === 'PATCH') {
      const body = JSON.parse(String(init.body))
      saves.push(body)
      await new Promise((resolve) => setTimeout(resolve, 30)) // a save takes a moment
      if (state.stale) {
        state.stale = false
        state.timings[digest] = { ...state.timings[digest]!, measurement: 'm2' }
        return jsonResponse({ detail: 'The drive was measured again since. Reload and choose the window again.' }, 409)
      }
      const window = saved({ start_us: body.start_us, end_us: body.end_us })
      state.timings[digest] = { ...state.timings[digest]!, window, window_blocker: start.blocker ?? null } as never
      state.drives = state.drives.map((d) => (d.digest === digest ? { ...d, window_saved: true } : d))
      return jsonResponse(window)
    }
    if (url.includes('/picture')) {
      const asked = new URL(url, 'http://x')
      pictures.push(`${asked.searchParams.get('role')} ${asked.searchParams.get('t_us')}`)
      return start.picture?.(asked) ?? new Response('jpeg')
    }
    gets.push(url)
    if (url === '/sessions/4') return jsonResponse(SESSION)
    if (url.endsWith('/sessions')) return jsonResponse([SESSION])
    if (url.startsWith('/sessions/4/tesla/capture')) return jsonResponse({
      session_id: 4, media_available: true, inspection_state: 'complete', inspection_job_id: 1, inspection_error: null,
      manifest_state: 'ready', digest: 'c', total_groups: 0, complete_groups: 0, incomplete_groups: 0, offset: 0,
      groups: [], quarantine: [], encrypted_folder: false, ...start.capture,
    })
    if (url === '/sessions/4/tesla/drives') return jsonResponse({ drives: state.drives })
    if (url === '/sessions/4/tesla/scenes') return jsonResponse({ scenes: [] })
    if (url.includes('/timing')) return jsonResponse(state.timings[digest])
    return jsonResponse(null)
  })
  useMapStore.setState({ selectedSessionId: 4, selectedProjectId: 1 })
  return { state, posts, gets, saves, pictures }
}

const field = (name: string) => screen.getByRole('textbox', { name }) as HTMLInputElement
const save = () => screen.getByRole('button', { name: 'Save window' }) as HTMLButtonElement
const measuredApi = (over: Record<string, unknown> = {}, picture?: NonNullable<Parameters<typeof api>[0]>['picture']) =>
  api({ drives: [drive('a', { measurement_state: 'complete' })], timings: { a: timing('a', over) }, picture })

async function retype(name: string, value: string) {
  await userEvent.clear(field(name))
  await userEvent.type(field(name), value)
}

it('measures only when asked, shows the run, cancels it and starts again', async () => {
  const { posts, state } = api()
  renderWithQuery(<ClipsTab />)
  const measure = await screen.findByRole('button', { name: 'Measure timing' })
  expect(screen.getByText(/about 5 seconds per recorded minute/)).toBeTruthy()
  expect(posts).toEqual([])
  await userEvent.dblClick(measure)
  expect(await screen.findByRole('progressbar', { name: 'Measurement progress' })).toBeTruthy()
  expect(posts).toEqual(['/sessions/4/tesla/drives/a/timing'])
  await userEvent.click(screen.getByRole('button', { name: 'Cancel measurement' }))
  expect(await screen.findByText('The measurement was cancelled.')).toBeTruthy()
  expect(posts.at(-1)).toBe('/jobs/queue/7/cancel')

  await userEvent.click(screen.getByRole('button', { name: 'Measure timing' }))
  expect(await screen.findByRole('progressbar', { name: 'Measurement progress' })).toBeTruthy()
  state.timings.a = unmeasured('a', { state: 'failed', error: 'The measurement failed (OSError).', job_id: 7 }) as never
  expect(await screen.findByText('The measurement failed (OSError).', {}, { timeout: 4000 })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Measure timing' })).toBeTruthy()
}, 10_000)

it('keeps the earlier result readable after a second measurement failed', async () => {
  measuredApi({ state: 'failed', error: 'The measurement failed (OSError).' })
  renderWithQuery(<ClipsTab />)
  expect(await screen.findByText('The measurement failed (OSError).')).toBeTruthy()
  expect(screen.getByText(/earlier result is shown here/)).toBeTruthy()
  expect(screen.getByRole('table', { name: 'Timing by minute' })).toBeTruthy()
})

it('says per minute and camera what was measured, with the methods behind Details', async () => {
  measuredApi()
  renderWithQuery(<ClipsTab />)
  const table = await screen.findByRole('table', { name: 'Timing by minute' })
  expect(within(table).getAllByRole('columnheader').map((c) => c.textContent)).toEqual(['Minute', 'Front', 'Back'])
  const rows = within(table).getAllByRole('row').slice(1)
  const summaries = (row: HTMLElement) =>
    within(row).getAllByRole('cell').map((c) => c.querySelector('summary')?.textContent ?? c.textContent)
  expect(summaries(rows[0]!)).toEqual(['Lined up', 'Lined up, lost frames'])
  expect(summaries(rows[1]!)).toEqual(['Lined up', 'Not lined up'])
  expect(summaries(rows[2]!)).toEqual(['Lined up', 'No file'])

  const back = within(rows[0]!).getAllByRole('cell')[1]!
  await userEvent.click(within(back).getByText('Lined up, lost frames'))
  expect(back.textContent).toContain('Starts 0.41 s after the front camera.')
  expect(back.textContent).toContain('3 frames lost.')
  expect(back.textContent).toContain('Telemetry: present. Position: present.')
  const details = within(back).getByText('Details').closest('details')!
  expect(details.open).toBe(false)
  await userEvent.click(within(back).getByText('Details'))
  expect(details.textContent).toContain('clip end')
  expect(rows[1]!.textContent).toContain('Too little agrees to line up every camera.')
  expect(rows[1]!.textContent).toContain('Telemetry: none. Position: none.')
  // The whole drive in words, the main thing first.
  for (const words of [
    'Not lined up: minute 2.', 'A camera has no file: minute 3.', 'Nothing recorded: 02:00.0 to 02:30.0.',
    /^Parked minutes often cannot be lined up/,
  ]) expect(screen.getByText(words)).toBeTruthy()
})

it('chooses a window with the keyboard alone, saves it once and shows the answer', async () => {
  const { saves } = measuredApi()
  renderWithQuery(<ClipsTab />)
  const from = (await screen.findByRole('slider', { name: 'Start' })) as HTMLInputElement
  const to = screen.getByRole('slider', { name: 'End' }) as HTMLInputElement
  // The longest window the server builds a scene from, not the longest it saves.
  expect([field('Start time').value, field('End time').value]).toEqual(['00:00.0', '00:20.0'])
  expect(to.getAttribute('aria-valuetext')).toBe('00:20.0')
  expect(screen.getByText(/^A 3D scene uses up to 20 seconds\. Route can show up to 2 minutes\./)).toBeTruthy()

  from.focus()
  await userEvent.keyboard('{ArrowLeft}{ArrowRight}{ArrowRight}{Shift>}{ArrowRight}{/Shift}')
  expect(field('Start time').value).toBe('00:02.1') // a second each, and a tenth with Shift
  fireEvent.change(from, { target: { value: '300' } }) // dragged
  expect(field('Start time').value).toBe('00:30.0')
  await retype('End time', '01:35.5')
  expect(to.getAttribute('aria-valuetext')).toBe('01:35.5')
  expect(screen.getByText('Length 01:05.5 of 03:30.0')).toBeTruthy()
  expect(screen.getByText('Not saved yet. Too long for a 3D scene, but Route can show it.')).toBeTruthy()

  save().focus()
  await userEvent.keyboard('{Enter}')
  expect(await screen.findByText('Ready for a 3D scene')).toBeTruthy()
  expect(saves).toEqual([{ start_us: 30 * SECOND, end_us: 95_500_000, measurement: 'm1' }])
  expect(screen.queryByText(/^Not saved yet/)).toBeNull()

  await userEvent.dblClick(save())
  await waitFor(() => expect(saves).toHaveLength(2))
})

it('refuses a range that cannot be saved, in words', async () => {
  measuredApi()
  renderWithQuery(<ClipsTab />)
  await screen.findByRole('slider', { name: 'Start' })
  for (const [start, end, said] of [
    ['00:50.0', '00:50.0', 'The end must be after the start.'],
    ['00:00.0', '02:00.1', 'The window can be at most 02:00.0 long.'],
    ['03:00.0', '03:40.0', 'The drive ends at 03:30.0.'],
    ['abc', '01:00.0', 'Write times as minutes:seconds, for example 01:30.5.'],
  ] as const) {
    await retype('Start time', start)
    await retype('End time', end)
    expect(screen.getByText(said)).toBeTruthy()
    expect(save().disabled).toBe(true)
  }
})

it('names the cameras a drive does not have before anything is saved', async () => {
  measuredApi({ cameras: ['front', 'back', 'left_repeater', 'right_repeater'] })
  renderWithQuery(<ClipsTab />)
  expect(await screen.findByText(
    'Not saved yet. A 3D scene needs all six cameras; this drive has no left pillar and no right pillar. Route can show it.',
  )).toBeTruthy()
})

it('says why the saved part cannot become a 3D scene, and that Route can show it', async () => {
  const blocker = 'A scene needs all six cameras. This window has no file of: left pillar, right pillar.'
  measuredApi({ window: saved(), window_blocker: blocker })
  renderWithQuery(<ClipsTab />)
  expect(await screen.findByText(`${blocker} Route can still show this part.`)).toBeTruthy()
  expect(screen.queryByText('Ready for a 3D scene')).toBeNull()
})

it('shows the saved window again, blocked with its reasons and gaps', async () => {
  measuredApi({
    window_blocker: 'The saved window is out of date. Save it again.',
    window: saved({
      status: 'blocked', measurement_current: false,
      reasons: [{ code: 'not_enough_evidence', message: 'Too little agrees to line up every camera.' }],
      holes: [{ role: 'front', holes: [[20 * SECOND, 25 * SECOND], [60 * SECOND, 60.03 * SECOND]] }, { role: 'back', holes: null }],
    }),
  })
  renderWithQuery(<ClipsTab />)
  expect(await screen.findByText('The saved window is out of date. Save it again.')).toBeTruthy()
  expect(screen.getAllByText('Too little agrees to line up every camera.').length).toBeGreaterThan(0)
  await userEvent.click(screen.getByText('Gaps in 2 cameras'))
  expect([field('Start time').value, field('End time').value]).toEqual(['00:10.0', '01:10.0'])
  expect(screen.getByText('Front: gaps at 00:20.0 (5.00 s), 01:00.0 (0.03 s).')).toBeTruthy()
  expect(screen.getByText('Back: gaps not known, not lined up.')).toBeTruthy()
})

it('keeps unsaved edits while the answer is refreshed', async () => {
  const { state, saves } = measuredApi()
  const { client } = renderWithQuery(<ClipsTab />)
  await screen.findByRole('slider', { name: 'Start' })
  await retype('Start time', '00:12.5')
  state.timings.a = timing('a', { window: saved(), state: 'cancelled' }) as never
  await client.refetchQueries()
  expect(await screen.findByText(/^The measurement was cancelled/)).toBeTruthy()
  expect(field('Start time').value).toBe('00:12.5')
  expect(screen.getByText(/^Not saved yet\./)).toBeTruthy()
  expect(saves).toEqual([])
})

it('reloads a changed measurement, keeps the typed range and lets it be saved again', async () => {
  const { state, saves } = measuredApi()
  renderWithQuery(<ClipsTab />)
  await screen.findByRole('slider', { name: 'Start' })
  await retype('Start time', '00:05.0')
  state.stale = true
  await userEvent.click(save())
  expect((await screen.findByRole('alert')).textContent).toMatch(/measured again since.*your range is kept/i)
  expect(field('Start time').value).toBe('00:05.0')
  await userEvent.click(save())
  await waitFor(() => expect(saves.map((s) => s.measurement)).toEqual(['m1', 'm2']))
  expect(await screen.findByText('Ready for a 3D scene')).toBeTruthy()
  expect(field('Start time').value).toBe('00:05.0')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('keeps several drives apart', async () => {
  const two = [
    drive('a', { measurement_state: 'complete' }),
    drive('b', { start_time: '2026-01-02T05:00:00', minutes: 1 }),
  ]
  const { gets } = api({ drives: two, timings: { a: timing('a'), b: unmeasured('b') } })
  renderWithQuery(<ClipsTab />)
  await screen.findByRole('table', { name: 'Timing by minute' })
  expect(screen.getByRole('button', { name: /3:00.*3 minutes, measured/, pressed: true })).toBeTruthy()
  await retype('Start time', '00:07.0')
  await userEvent.click(screen.getByRole('button', { name: /5:00.*1 minute, not measured/ }))
  // Not for a moment the other drive's result.
  expect(screen.queryByRole('table', { name: 'Timing by minute' })).toBeNull()
  expect(screen.queryByRole('slider', { name: 'Start' })).toBeNull()
  expect(await screen.findByRole('button', { name: 'Measure timing' })).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: /3:00/ }))
  await waitFor(() => expect(field('Start time').value).toBe('00:07.0'))
  expect(gets.filter((u) => u.includes('/drives/b/'))).toHaveLength(1)
})

it('follows a measurement although an earlier question was answered before it started', async () => {
  const { state } = api()
  const { client } = renderWithQuery(<ClipsTab />)
  client.setDefaultOptions({ queries: { retry: false, staleTime: 30_000 } })
  await userEvent.click(await screen.findByRole('button', { name: 'Measure timing' }))
  expect(await screen.findByRole('progressbar', { name: 'Measurement progress' })).toBeTruthy()
  state.timings.a = timing('a') as never
  state.drives = [drive('a', { measurement_state: 'complete' })]
  expect(await screen.findByRole('table', { name: 'Timing by minute' }, { timeout: 4000 })).toBeTruthy()
  await waitFor(() => expect(screen.getByText('3 minutes, measured')).toBeTruthy(), { timeout: 4000 })
}, 10_000)

it('can still save a window while the drive is away, and offers no measurement', async () => {
  const { saves, pictures } = api({
    capture: { media_available: false },
    drives: [drive('a', { measurement_state: 'complete' })],
    timings: { a: timing('a') },
  })
  renderWithQuery(<ClipsTab />)
  await screen.findByRole('slider', { name: 'Start' })
  expect((screen.getByRole('button', { name: 'Measure again' }) as HTMLButtonElement).disabled).toBe(true)
  await userEvent.click(save())
  await waitFor(() => expect(saves).toHaveLength(1))
  expect(pictures).toEqual([]) // there is nothing to read them from
})

// ---- Pictures ----

const figure = (name: string) => screen.getByText(name, { selector: 'figcaption strong' }).closest('figure')!
const shows = (name: string) => within(figure(name)).queryByRole('img')?.getAttribute('alt')

it('shows every camera and the strip before measuring, and does not claim that they match', async () => {
  const { pictures } = api({ timings: { a: unmeasured('a', { cameras: ['front', 'back', 'left_pillar'] }) } })
  renderWithQuery(<ClipsTab />)
  // The middle of the drive.
  await waitFor(() => expect(shows('Left pillar')).toBe('Left pillar camera at 01:45.0'))
  expect(shows('Front')).toBe('Front camera at 01:45.0')
  expect(screen.getByText(/^Each camera counts from the start of its own file/)).toBeTruthy()
  expect(screen.queryByText('Lined up')).toBeNull()
  expect(screen.queryByRole('slider', { name: 'Start' })).toBeNull()
  await waitFor(() => expect(pictures.filter((p) => p.startsWith('front'))).toHaveLength(9)) // one and the strip's eight
  fireEvent.change(screen.getByRole('slider', { name: 'Moment shown' }), { target: { value: '30' } })
  await waitFor(() => expect(shows('Back')).toBe('Back camera at 00:03.0'))
})

it('never asks for more than two pictures at once, and asks again when the server is busy', async () => {
  let now = 0
  let most = 0
  let busy = 1
  const { pictures } = measuredApi({}, async () => {
    most = Math.max(most, ++now)
    await new Promise((resolve) => setTimeout(resolve, 5))
    now--
    return busy-- > 0 ? jsonResponse({ detail: 'Other pictures are still being read.' }, 503) : new Response('jpeg')
  })
  renderWithQuery(<ClipsTab />)
  await waitFor(() => expect(pictures).toHaveLength(15), { timeout: 4000 }) // six cameras, eight of the strip, one again
  await waitFor(() => expect(shows('Front')).toBe('Front camera at 00:10.0'))
  expect(most).toBe(2)
})

it('shows the edge that is moved, and says how each camera is lined up there', async () => {
  measuredApi()
  renderWithQuery(<ClipsTab />)
  await waitFor(() => expect(shows('Back')).toBe('Back camera at 00:10.0')) // the middle of the part
  expect(figure('Back').textContent).toBe('BackLined up')
  await retype('End time', '01:35.0')
  await waitFor(() => expect(shows('Back')).toBe('Back camera at 01:35.0'))
  expect(figure('Back').textContent).toBe('BackNot lined up')
  fireEvent.change(screen.getByRole('slider', { name: 'Start' }), { target: { value: '1600' } })
  await waitFor(() => expect(shows('Front')).toBe('Front camera at 02:40.0'))
  expect(figure('Back').textContent).toBe('BackNo file')
})

it('says in place of a picture why there is none, and gives the memory of old ones back', async () => {
  measuredApi({}, (url) => (url.searchParams.get('role') === 'back' && url.searchParams.get('t_us') === '10000000'
    ? jsonResponse({ detail: 'This camera has a gap here.' }, 404)
    : new Response('jpeg')))
  renderWithQuery(<ClipsTab />)
  expect(await screen.findByText('This camera has a gap here.')).toBeTruthy()
  fireEvent.change(screen.getByRole('slider', { name: 'Moment shown' }), { target: { value: '50' } })
  await waitFor(() => expect(shows('Back')).toBe('Back camera at 00:05.0'))
  expect(URL.revokeObjectURL).toHaveBeenCalled()
})

// ---- Reconstruct ----

it('says in Reconstruct that no window is saved yet', async () => {
  api()
  renderWithQuery(<ReconstructSection />)
  expect(await screen.findByText('No part of a drive is saved yet')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Open Clips' }))
  expect(useMapStore.getState().requestedTab).toBe('review')
})
