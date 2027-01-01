// @vitest-environment jsdom
// level: component; area: reconstruct
import userEvent from '@testing-library/user-event'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { onlineManager, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { queryClient as appClient } from '../../shared/api/queryClient'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { listed } from '../../test/sessions'
import { settingsFixture } from '../../test/settings'
import type { Job } from '../../types/api'
import ReconstructTab from './ReconstructTab'
import { describeMissing } from './describeMissing'

const run = (id: number, over: Partial<Job> = {}): Job => ({
  id, type: 'reconstruction', effective_splat_settings: null, picture: null, session_id: 42,
  source_session_ids: null, sessions_left_out: [], status: 'complete', preset: 'quick', progress_pct: 100,
  step: 'done', frames_used: 71, started_at: '2026-10-14T10:00:00Z', completed_at: '2026-10-14T10:14:00Z',
  error_msg: null, ...over,
})
const live = (id: number, over: Partial<Job> = {}) =>
  run(id, { status: 'running_gsplat', step: 'iter 775/1250', progress_pct: 62.4, completed_at: null, ...over })
const failed = run(5, { status: 'failed', step: 'failed', progress_pct: 25, error_msg: 'No initial pair' })

const photo = (id: number, usable = true) => ({ id, session_id: 42, filename: `${id}.jpg`, usable, flag: usable ? 'good' : 'blurry', timestamp: null })
const report = {
  usable_frames: 71, total_frames: 75, safe_to_reconstruct: 'caution', recommended_action: 'If the photos look good, try a quick run.',
  warnings: ['One GPS jump looks wrong, so positions may be off.'], gps: { completeness_pct: 100 },
  timestamps: { completeness_pct: 98.7, gap_count: 0, duplicate_frames: 3 }, coverage: { estimated_overlap_pct: 89.9 },
}
const card = {
  reconstruction_id: 1,
  frame_counts: { frames_used: 71, frames_registered: 69, registration_completeness_pct: 97.2 },
  density: { gaussian_count: 24595 }, reprojection_error: { mean_px: 1.512, std_px: 0.4 },
  quality: { psnr_final: 28.1, ssim_final: 0.91, psnr_trend: { start: 15, end: 28.1, delta: 13.1 } },
  coverage_gaps: { total_gaps: 479, by_level: { severe: 79, weak: 400 } },
}

/** The server as it is at the start. A test may change it while the screen is open. */
function server(over: Record<string, unknown> = {}) {
  const state = {
    jobs: [] as Job[], photos: Array.from({ length: 75 }, (_, i) => photo(i + 1, i > 3)), selection: [] as number[],
    sizes: { left_out: 0, memory_short: null } as object, use: Array.from({ length: 71 }, (_, i) => i + 5), preset: 'quick', queue: [] as object[],
    colmap: true, trainer: true, remote: false, own: [7, 8, 9], diagnostics: { model_found: true, sessions: [], unregistered_images: [] } as object,
    sent: [] as { url: string; body: unknown }[], start: () => jsonResponse({ id: 6 }), ...over,
  }
  mockApi((url, init) => {
    if (init.method === 'POST') state.sent.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined })
    if (url.startsWith('/jobs/?session_id=42')) return jsonResponse(state.jobs)
    if (url === '/jobs/queue?status=running&limit=200') return jsonResponse(state.queue)
    if (url === '/sessions') return jsonResponse([listed(42, 'North field', { photo_count: 75 }), listed(43, 'South field'), listed(44, 'Saturday drive', { source: 'tesla' })])
    if (url === '/sessions/42') return jsonResponse({ id: 42, name: 'North field', photo_count: 75, usable_count: 71, source: 'drone' })
    if (url === '/images?session_id=42') return jsonResponse(state.photos)
    if (url === '/settings') return jsonResponse({ ...settingsFixture, reconstruction: { ...settingsFixture.reconstruction, default_preset: state.preset } })
    if (url === '/target-areas/') return jsonResponse([{ id: 3, name: 'Roof' }])
    if (url === '/reconstruction/frame-selection/42') return jsonResponse({ image_ids: state.selection })
    if (url === '/reconstruction/preflight/42') return jsonResponse(report)
    if (url === '/coverage/results?session_id=42') return jsonResponse({ coverage_pct: 100 })
    if (url.startsWith('/reconstruction/photo-sizes?')) return jsonResponse({ total: state.use.length, image_ids: state.use, ...state.sizes })
    if (url === '/system/resources') {
      return jsonResponse({
        colmap_available: state.colmap, remote_worker_enabled: state.remote, workflows: [],
        accelerator: { splat_backend_available: state.trainer },
        tools: [{ key: 'colmap', install_commands: { macos: 'brew install colmap' } }],
      })
    }
    if (url === '/reconstruction/start') return state.start()
    if (url.endsWith('/restart-plan')) return jsonResponse({ allowed: true, reason: null, preset: 'quick', photo_count: 40 })
    if (url.endsWith('/restart')) return jsonResponse({ id: 6 })
    if (url.endsWith('/quality-scorecard')) return jsonResponse(card)
    if (url.endsWith('/diagnostics')) return jsonResponse(state.diagnostics)
    if (url.endsWith('/photos')) return jsonResponse(state.own)
    if (url.endsWith('/status')) return jsonResponse({ session_id: 43, frames_registered: 69, frames_used: 71 })
    if (url.includes('/log?')) return jsonResponse({ lines: ['mapper: no pair'] })
    if (url.endsWith('/accuracy-report')) return jsonResponse({ rmse: { x_m: 0.01, y_m: 0.02, z_m: 0.05, '3d_m': 0.055 } })
    if (init.method === 'POST') return jsonResponse({})
    return new Response('nope', { status: 404 })
  })
  return state
}

function show(over: Record<string, unknown> = {}) {
  useMapStore.setState({ selectedProjectId: null, selectedSessionId: 42, requestedTab: null })
  const state = server(over)
  return { state, ...renderWithQuery(<ReconstructTab />) }
}

const start = () => screen.findByRole<HTMLButtonElement>('button', { name: 'Start run' })
const why = (button: HTMLElement) => document.getElementById(button.getAttribute('aria-describedby')!)?.textContent
const beside = (name: string) => within(screen.getByRole('region', { name }))

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedProjectId: null, selectedSessionId: null }) })

describe('before a run', () => {
  it('shows what the run will use and what the check found', async () => {
    show()
    expect(await screen.findByRole('heading', { level: 1, name: 'New run' })).toBeTruthy()
    expect(await screen.findByText('71 of 75 photos.')).toBeTruthy()
    expect(screen.getByText('4 blurry ones are skipped.')).toBeTruthy()
    const pictures = [...document.querySelectorAll('.fm-few img')].map((img) => img.getAttribute('src'))
    expect(pictures).toHaveLength(10)
    expect(pictures[0]).toBe('/images/5/thumb') // the first four are the blurry ones
    expect(pictures.at(-1)).toBe('/images/75/thumb')

    const check = beside('Check before the run')
    expect(check.getByText('Check this')).toBeTruthy()
    expect(check.getByText('One GPS jump looks wrong, so positions may be off.')).toBeTruthy()
    for (const [name, value] of [['GPS', '100%'], ['Time', '99%'], ['Overlap', '90%'], ['Coverage', '100%'], ['Gaps', '0'], ['Duplicates', '3']]) {
      expect(check.getByText(name!).parentElement!.textContent).toBe(`${name}${value}`)
    }
    await userEvent.click(screen.getByRole('button', { name: 'Choose in Frames' }))
    expect(useMapStore.getState().requestedTab).toBe('review')
  })

  it('says when only photos ticked in Frames are used, and shows those', async () => {
    show({ selection: [10, 11], use: [10, 11] })
    expect(await screen.findByText('2 of 75 photos,')).toBeTruthy()
    expect(screen.getByText('ticked in Frames.')).toBeTruthy()
    await waitFor(() => expect(document.querySelectorAll('.fm-few img')).toHaveLength(2))
    expect(screen.queryByText(/skipped/)).toBeNull()
  })

  it('has both qualities with what they do here, and begins with the one from Settings', async () => {
    const { state } = show({ preset: 'full' })
    await start()
    const quality = within(screen.getByRole('group', { name: 'Quality' }))
    const full = quality.getByRole<HTMLInputElement>('radio', { name: /^Full/ })
    await waitFor(() => expect(full.checked).toBe(true))
    expect(quality.getByText('1,250 iterations, up to 350,000 Gaussians')).toBeTruthy()
    expect(quality.getByText('30,000 iterations, up to 1,000,000 Gaussians')).toBeTruthy()
    await userEvent.click(quality.getByRole('radio', { name: /^Quick/ }))
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Area' }), 'Roof')
    expect(screen.getByText('taken in Roof.')).toBeTruthy()
    await userEvent.click(await start())
    await waitFor(() => expect(state.sent).toEqual([
      { url: '/reconstruction/start', body: { session_id: 42, preset: 'quick', target_area_id: 3 } },
    ]))
  })

  it('merges other sessions with the open one, which is always part of it', async () => {
    const { state } = show()
    await userEvent.click(await screen.findByText('Merge with other sessions'))
    expect(screen.queryByRole('checkbox', { name: /North field/ })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: /Saturday drive/ })).toBeNull() // a drive cannot be merged
    await userEvent.click(await screen.findByRole('checkbox', { name: /South field/ }))
    expect(await screen.findByText('from 2 sessions.')).toBeTruthy()
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toContain('/reconstruction/photo-sizes?session_ids=42&session_ids=43&preset=quick')
    await userEvent.click(await start())
    await waitFor(() => expect(state.sent[0]!.body).toEqual({ session_ids: [42, 43], preset: 'quick' }))
  })

  it.each([
    [{}, /^Will produce a 3D scene\./],
    [{ trainer: false }, /^Camera positions only: no splat trainer found/],
    [{ colmap: false, trainer: false, remote: true }, /^Runs on your remote worker/],
  ])('says what Start will give, and starts once: %o', async (over, words) => {
    const { state } = show(over)
    await screen.findByText(words)
    const button = await start()
    expect(why(button)).toMatch(words)
    await userEvent.dblClick(button)
    await waitFor(() => expect(state.sent).toHaveLength(1))
  })

  it('says how long the last run of this quality took', async () => {
    show({ jobs: [run(3, { preset: 'full', completed_at: '2026-10-14T12:20:00Z' }), run(1)] })
    const button = await start()
    await waitFor(() => expect(why(button)).toBe('Will produce a 3D scene. Run 1 took 14 min.'))
    await userEvent.click(screen.getByRole('radio', { name: /^Full/ }))
    expect(why(button)).toBe('Will produce a 3D scene. Run 3 took 2 h 20 min.')
  })

  it('does not start without COLMAP, and says how to get it', async () => {
    show({ colmap: false })
    await screen.findByText(/Cannot start: COLMAP not found/)
    const button = await start()
    expect(button.disabled).toBe(true)
    expect(why(button)).toBe('Cannot start: COLMAP not found. Install it with:brew install colmap')
  })

  it('does not start without photos, and says so', async () => {
    show({ use: [] })
    const button = await start()
    await waitFor(() => expect(why(button)).toBe('There are no photos to use.'))
    expect(button.disabled).toBe(true)
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Area' }), 'Roof')
    await waitFor(() => expect(why(button)).toBe('No photo was taken in this area.'))
  })

  it('keeps the reason beside the button when a start is refused', async () => {
    show({ start: () => jsonResponse({ detail: 'The disk is full' }, 422) })
    await userEvent.click(await start())
    expect((await screen.findByRole('alert')).textContent).toBe('The disk is full')
    expect((await start()).disabled).toBe(false)
  })

  it('warns about photos of another size, and about too little memory for a full run', async () => {
    const { state } = show({ sizes: { total: 240, left_out: 38, kept_filename: 'DJI_0001.JPG', kept_width: 4000, kept_height: 3000, memory_short: null } })
    expect(await screen.findByText(/38 of 240 photos have another size and will be left out/)).toBeTruthy()
    state.sizes = { total: 240, left_out: 0, memory_short: { needed_gb: 28.4, total_gb: 16 } }
    await userEvent.click(screen.getByRole('radio', { name: /^Full/ }))
    expect((await screen.findByText(/Too little memory for these pictures/)).textContent).toMatch(/28 GB for them alone.* 16 GB for everything.*Quick/)
  })

  it('loads and starts while the browser is offline', async () => {
    useMapStore.setState({ selectedSessionId: 42 })
    const state = server()
    appClient.mount()
    try {
      window.dispatchEvent(new Event('offline'))
      expect(onlineManager.isOnline()).toBe(false)
      render(<QueryClientProvider client={appClient}><ReconstructTab /></QueryClientProvider>)
      await userEvent.click(await start())
      await waitFor(() => expect(state.sent).toHaveLength(1))
    } finally {
      cleanup()
      appClient.clear()
      appClient.unmount()
      onlineManager.setOnline(true)
    }
  })
})

describe('during a run', () => {
  it('takes the page and the focus to the progress after Start', async () => {
    const { state } = show()
    state.start = () => { state.jobs = [live(6, { status: 'running_colmap', step: 'writing workspace', progress_pct: 2 })]; return jsonResponse({ id: 6 }) }
    await userEvent.click(await start())
    const title = await screen.findByRole('heading', { level: 1, name: 'Run 6, quick' })
    await waitFor(() => expect(document.activeElement).toBe(title))
    expect(screen.getByText('Preparing the photos')).toBeTruthy()
    // The way to another run is folded, and off for now.
    expect(screen.queryByRole('button', { name: 'Start run' })).toBeNull()
    await userEvent.click(screen.getByText('New run'))
    const button = await start()
    expect(button.disabled).toBe(true)
    expect(why(button)).toBe('Run 6 is not finished yet.')
  })

  it('says how far it is, what is done and what comes', async () => {
    show({ jobs: [live(6), run(1)] })
    expect(await screen.findByText('62%')).toBeTruthy()
    expect(screen.getByText('Training the scene')).toBeTruthy()
    expect(screen.getByRole('progressbar', { name: 'Run 6: progress' }).getAttribute('aria-valuenow')).toBe('62')
    const steps = beside('Steps')
    expect((await steps.findByText('69 of 71 photos placed'))).toBeTruthy()
    expect(steps.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Prepare 71 photos copied', 'Align 69 of 71 photos placed', 'Train Now: iteration 775 of 1250', '4View You can open the scene when it is ready',
    ])
    expect(screen.getByText('Run 1 took').parentElement!.textContent).toBe('Run 1 took14 min')
    // Its own photos, not those the session has now.
    await waitFor(() => expect([...document.querySelectorAll('.fm-few img')].map((img) => img.getAttribute('src'))).toEqual(['/images/7/thumb', '/images/8/thumb', '/images/9/thumb']))
  })

  it.each([
    [{ status: 'running_colmap', step: 'feature matching', progress_pct: 20 }, 'Aligning the photos', 'Align Now: finding the same details in other photos'],
    [{ status: 'cancelling', step: 'iter 775/1250' }, 'Cancelling the run', null],
    [{ status: 'running_remote', step: 'Remote worker: training' }, 'Working on the other computer', null],
  ] as const)('has words for %o', async (over, doing, step) => {
    show({ jobs: [live(6, over)] })
    expect(await screen.findByText(doing)).toBeTruthy()
    // Another computer has steps of its own, and says which.
    if (step) expect(beside('Steps').getAllByRole('listitem')[1]!.textContent).toBe(step)
    else expect(screen.queryByRole('region', { name: 'Steps' })).toBeNull()
    if (over.status === 'running_remote') expect(screen.getByText('Remote worker: training')).toBeTruthy()
  })

  it('names the run that a waiting one waits for, and changes by itself when it starts', async () => {
    const waiting = live(6, { status: 'pending', step: 'pending', progress_pct: 0, started_at: null })
    const { state, client } = show({ jobs: [waiting], queue: [{ id: 1, job_type: 'reconstruction', target_id: 7, status: 'running' }] })
    expect(await screen.findByText('Queued')).toBeTruthy()
    expect(await screen.findByText('Waits for run 7 (South field) to finish.')).toBeTruthy()
    expect(screen.queryByText('0%')).toBeNull()

    state.queue = [{ id: 2, job_type: 'tesla_scene', target_id: 44, status: 'running' }]
    await act(() => client.invalidateQueries({ queryKey: ['queue-running'] }))
    expect(await screen.findByText('Waits for the scene of a drive (Saturday drive) to finish.')).toBeTruthy()

    state.queue = []
    await act(() => client.invalidateQueries({ queryKey: ['queue-running'] }))
    expect(await screen.findByText('Starts in a moment.')).toBeTruthy()

    state.jobs = [live(6)]
    await act(() => client.invalidateQueries({ queryKey: ['jobs'] }))
    expect(await screen.findByText('Training the scene')).toBeTruthy()
  })

  it('asks before it cancels, and does not cancel when one keeps it running', async () => {
    const { state } = show({ jobs: [live(6, { status: 'running_remote' })] })
    const cancel = await screen.findByRole('button', { name: 'Cancel run' })
    await userEvent.click(cancel)
    let dialog = screen.getByRole('alertdialog', { name: 'Cancel run 6?' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep running' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(state.sent).toEqual([])
    await userEvent.click(cancel)
    dialog = screen.getByRole('alertdialog', { name: 'Cancel run 6?' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel run' }))
    await waitFor(() => expect(state.sent.map(({ url }) => url)).toEqual(['/reconstruction/6/cancel']))
  })

  it('has the form again when the run is finished, and keeps the focus', async () => {
    const { state, client } = show({ jobs: [live(6)] })
    const title = await screen.findByRole('heading', { level: 1, name: 'Run 6, quick' })
    title.focus()
    state.jobs = [run(6)]
    await act(() => client.invalidateQueries({ queryKey: ['jobs'] }))
    expect(await start()).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1, name: 'New run' }))
    expect(beside('Run 6, quick').getByText('Complete')).toBeTruthy()
  })
})

describe('after a failed run', () => {
  it('reaches Start again, the reason and the log by keyboard, before anything else', async () => {
    const { state } = show({ jobs: [failed] })
    expect(await screen.findByRole('heading', { level: 1, name: 'Run 5, quick' })).toBeTruthy()
    expect(screen.getByText('Failed')).toBeTruthy()
    const again = await screen.findByRole('button', { name: 'Start again' })
    const log = await screen.findByText('Show log (1 line)')
    const reached: (Element | null)[] = []
    for (let i = 0; i < 5; i += 1) { await userEvent.tab(); reached.push(document.activeElement) }
    expect(reached[0]).toBe(screen.getByRole('region', { name: 'What went wrong' }))
    expect(reached).toContain(again)
    expect(reached).toContain(log)
    state.jobs = [live(6), failed]
    again.focus()
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(state.sent.map(({ url }) => url)).toEqual(['/reconstruction/5/restart']))
    const title = await screen.findByRole('heading', { level: 1, name: 'Run 6, quick' })
    await waitFor(() => expect(document.activeElement).toBe(title))
  })

  it('does not start again without COLMAP', async () => {
    show({ colmap: false, jobs: [failed] })
    const again = await screen.findByRole<HTMLButtonElement>('button', { name: 'Start again' })
    await waitFor(() => expect(again.disabled).toBe(true))
    expect(why(again)).toMatch(/COLMAP not found/)
  })

  it('leaves an older failure in the list, where it can be opened', async () => {
    show({ jobs: [run(6), failed] })
    expect(await screen.findByRole('heading', { level: 1, name: 'New run' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Start again' })).toBeNull()
    await userEvent.click(beside('All runs').getByRole('button', { name: /Run 5, quick.*Failed/ }))
    expect(await beside('Run 5, quick').findByRole('button', { name: 'Start again' })).toBeTruthy()
  })
})

describe('what a run made', () => {
  it('shows its picture, its numbers and its file', async () => {
    show({ jobs: [run(1, { picture: '/reconstruction/1/thumbnail' })] })
    await start()
    const about = beside('Run 1, quick')
    expect(await about.findByText('69 of 71')).toBeTruthy()
    expect(document.querySelector('aside img')!.getAttribute('src')).toBe('/reconstruction/1/thumbnail')
    expect(about.getByText(/^71 photos, .*2026, took 14 min$/)).toBeTruthy()
    expect(about.getByText('1.5 px')).toBeTruthy()
    expect(about.getByText('24,595')).toBeTruthy()
    expect(about.getByText('479 cells')).toBeTruthy()
    const file = about.getByRole('link', { name: 'Download PLY' })
    expect(file.getAttribute('href')).toBe('/reconstruction/1/splat?lod=full')
    expect(file.getAttribute('download')).toBe('splat_1.ply')

    await userEvent.click(about.getByRole('button', { name: 'Quality report' }))
    expect(about.getByText('28.10 dB')).toBeTruthy()
    expect(about.getByText('severe 79, weak 400')).toBeTruthy()
    expect(about.getByRole('link', { name: 'As a JSON file' }).getAttribute('href')).toBe('/reconstruction/1/quality-scorecard')
    await userEvent.click(about.getByRole('button', { name: 'Control points' }))
    expect(about.queryByText('28.10 dB')).toBeNull()
    expect(about.getByRole('textbox', { name: 'Control points as JSON' })).toBeTruthy()
    await userEvent.click(about.getByRole('button', { name: 'Work out the error' }))
    expect(await about.findByText('0.055 m')).toBeTruthy()
    expect(fetch).toHaveBeenCalledWith('/georeferencing/sessions/42/accuracy-report', expect.objectContaining({ method: 'POST' }))
  })

  it('shows a photo of the run if it has no picture', async () => {
    show({ jobs: [run(1)] })
    await waitFor(() => expect(document.querySelector('aside img')?.getAttribute('src')).toBe('/images/7/thumb'))
  })

  it.each([
    ['failed', 'mapping'], ['cancelled', 'cancelled'], ['complete', 'colmap_only'], ['archived', 'done'],
  ] as const)('has no file for a %s run at %s', async (status, step) => {
    show({ jobs: [run(9), run(1, { status, step })] })
    await userEvent.click(await screen.findByRole('button', { name: /^Run 1, quick/ }))
    const about = beside('Run 1, quick')
    expect(about.queryByRole('link', { name: 'Download PLY' })).toBeNull()
    if (status === 'complete') expect(about.getByText(/no 3D scene/)).toBeTruthy()
  })

  it('finds a run that is not among the newest of all sessions', async () => {
    show({ jobs: Array.from({ length: 60 }, (_, i) => run(60 - i)) })
    expect(await screen.findByRole('button', { name: /^Run 1, quick/ })).toBeTruthy()
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toContain('/jobs/?session_id=42&limit=200')
  })

  it('has nothing beside the form when there is no run', async () => {
    show()
    await start()
    expect(screen.queryByRole('complementary')).toBeNull()
  })

  it('does not call a merge that lost a session complete', async () => {
    show({
      jobs: [run(1, { source_session_ids: [42, 43], sessions_left_out: [43] })],
      diagnostics: {
        model_found: true, unregistered_images: [{ id: 5, filename: 'lost.jpg' }],
        sessions: [missing(9, 9, null), missing(1, 0, [1, 'lost.jpg', 'lost.jpg'], 'South field')],
      },
    })
    expect(await screen.findByText('Partly complete')).toBeTruthy()
    expect(screen.queryByText('Complete')).toBeNull()
    expect((await screen.findByText(/South field: none of 1 photos placed/))).toBeTruthy()
    await userEvent.click(screen.getByText('The photo that was not placed'))
    expect(await screen.findByText('lost.jpg')).toBeTruthy()
  })

  it('says that the files of a run are gone instead of 0 placed', async () => {
    show({ jobs: [run(1)], diagnostics: { model_found: false, sessions: [], unregistered_images: [] } })
    expect(await screen.findByText(/COLMAP folder is not on this computer/)).toBeTruthy()
  })
})

const missing = (total: number, placed: number, gap: [number, string, string] | null, name = 'North field') => ({
  session_id: 42, name, total, placed, longest_gap: gap && { count: gap[0], first: gap[1], last: gap[2] },
})

it('tells a missing block from misses that are spread out', () => {
  expect(describeMissing(missing(240, 218, [22, 'a.jpg', 'b.jpg']))).toMatch(/22 in a row are missing, a\.jpg to b\.jpg/)
  expect(describeMissing(missing(240, 218, [2, 'a.jpg', 'b.jpg']))).toMatch(/spread out, at most 2 in a row/)
  expect(describeMissing(missing(9, 6, [3, 'a.jpg', 'c.jpg']))).toMatch(/3 in a row are missing/)
  expect(describeMissing(missing(9, 8, [1, 'a.jpg', 'a.jpg']))).toBe('8 of 9 photos placed. Missing: a.jpg.')
  expect(describeMissing(missing(9, 0, [9, 'a.jpg', 'i.jpg']))).toBe('none of 9 photos placed')
  expect(describeMissing(missing(9, 9, null))).toBe('all 9 photos placed')
})

it('asks for a session when none is chosen', async () => {
  server()
  renderWithQuery(<ReconstructTab />)
  await userEvent.click(screen.getByRole('button', { name: 'Open Overview' }))
  expect(useMapStore.getState().requestedTab).toBe('overview')
})
