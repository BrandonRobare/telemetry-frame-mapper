// level: component; area: reconstruction-splat
import userEvent from '@testing-library/user-event'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { computer } from '../../test/computer'
import { listed } from '../../test/sessions'
import { useMapStore } from '../../shared/stores/mapStore'
import { useToast } from '../../shared/hooks/useToast'
import type { Job } from '../../types/api'
import JobsTab from './JobsTab'
import { settingsLine } from './settingsLine'

vi.mock('../../shared/api/reconstructionStatusEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/api/reconstructionStatusEvents')>()),
  useReconstructionStatusEvents: () => undefined,
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useMapStore.setState({ selectedSessionId: null, requestedTab: null })
  useToast.setState({ toasts: [] })
})

const longError = `COLMAP mapper failed: ${'no initial image pair found. '.repeat(40)}END`

const run = (id: number, status: string, over: Partial<Job> = {}) => ({
  id, type: 'reconstruction', session_id: 3, source_session_ids: null, sessions_left_out: [], status, preset: 'quick',
  progress_pct: 25, step: 'mapping', frames_used: 40, started_at: `2026-08-12T00:${String(id % 60).padStart(2, '0')}:00Z`,
  completed_at: '2026-08-12T01:00:00Z', error_msg: null, effective_splat_settings: null, picture: null, ...over,
}) as Job
const live = { completed_at: null }
const failed = run(5, 'failed', { error_msg: longError })

interface Setup {
  runs?: Job[]
  lines?: string[]
  plan?: object
  builds?: object[]
}

function setup({ runs = [failed], lines = [], plan, builds = [] }: Setup = {}) {
  let all = runs
  const posts: unknown[] = []
  const pages: string[] = []
  mockApi((url, init) => {
    if (url.startsWith('/jobs/?')) {
      const query = new URLSearchParams(url.split('?')[1])
      const [skip, limit] = [Number(query.get('skip')), Number(query.get('limit'))]
      if (limit > 200) throw new Error('/jobs/ gives at most 200')
      pages.push(url)
      return jsonResponse(all.slice(skip, skip + limit))
    }
    if (url.startsWith('/jobs/queue')) return jsonResponse(builds)
    if (url === '/sessions/5/tesla/scenes') return jsonResponse({ scenes: [] })
    if (url === '/system/resources') return jsonResponse({ ...computer, colmap_available: true })
    if (url === '/sessions') return jsonResponse([listed(3, 'Barn roof', { picture: '/images/7/thumbnail' }), listed(4, 'North field'), listed(5, 'Harbour road', { source: 'tesla', imported_at: '2026-08-10T00:00:00Z' })])
    if (/^\/reconstruction\/\d+\/log/.test(url)) return jsonResponse({ lines })
    if (url.endsWith('/restart-plan')) return jsonResponse(plan ?? { allowed: true, reason: null, preset: 'quick', photo_count: 40 })
    if (url === '/reconstruction/5/restart') {
      posts.push(JSON.parse(init.body as string))
      const next = run(6, 'pending', { ...live, started_at: null, progress_pct: 0 })
      all = [next, ...all]
      return jsonResponse(next)
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  const { container } = renderWithQuery(<JobsTab />)
  return { posts, pages, container }
}

/** The rows that name a run, without those that show its details. */
const rows = async () => (await screen.findAllByRole('row')).slice(1).filter((row) => row.childElementCount > 1)
const names = async () => (await rows()).map((row) => within(row).getAllByRole('button')[0]!.querySelector('strong')!.textContent)
const cells = (row: HTMLElement) => within(row).getAllByRole('cell').slice(1).map((cell) => cell.textContent)
const nameOf = (row: HTMLElement) => within(row).getByRole('button')

describe('the list', () => {
  it('shows what is being worked on, then what waits, then the newest', async () => {
    const { container } = setup({
      runs: [
        run(9, 'pending', { ...live, started_at: null }),
        run(8, 'complete', { session_id: 4, picture: '/reconstruction/8/thumbnail' }),
        run(2, 'running_gsplat', { ...live, progress_pct: 62.7, source_session_ids: [3, 4] }),
        run(4, 'cancelled'),
      ],
    })
    await screen.findByText('Barn roof and 1 more')
    const [first, ...rest] = await rows()
    expect(await names()).toEqual(['Barn roof and 1 more', 'Barn roof', 'North field', 'Barn roof'])
    expect(nameOf(first!).textContent).toContain('Run 2, quick')
    expect(cells(first!)[0]).toBe('62%, training')
    expect(screen.getByRole('progressbar', { name: 'Run 2, quick: progress' }).getAttribute('aria-valuenow')).toBe('62')
    expect(rest.map((row) => cells(row)[0])).toEqual(['Queued', 'Complete', 'Cancelled'])
    expect(cells(rest[0]!).slice(1)).toEqual(['40', '–', '–'])
    // Its scene, or a photo of its session until there is one.
    expect([...container.querySelectorAll('img')].map((img) => new URL(img.src).pathname)).toEqual([
      '/images/7/thumbnail', '/images/7/thumbnail', '/reconstruction/8/thumbnail', '/images/7/thumbnail',
    ])
  })

  it.each([
    ['cancelling', 'Cancelling'], ['running_remote', '25%, remote worker'], ['waiting_for_operator', 'waiting_for_operator'],
  ])('says "%s" as "%s"', async (status, words) => {
    setup({ runs: [run(1, status, live)] })
    expect(cells((await rows())[0]!)[0]).toBe(words)
  })

  it('leaves out the builds of drives that were deleted, whoever has their number now', async () => {
    const build = (id: number, target: number, day: string) =>
      ({ id, target_id: target, status: 'completed', error_msg: null, created_at: `${day}T00:00:00Z`, started_at: `${day}T00:00:00Z`, completed_at: `${day}T01:00:00Z` })
    setup({ runs: [run(8, 'complete')], builds: [build(1, 5, '2026-08-11'), build(2, 5, '2026-08-09'), build(3, 4, '2026-08-11'), build(4, 77, '2026-08-11')] })
    await screen.findByText('Harbour road')
    await waitFor(async () => expect(await names()).toEqual(['Barn roof', 'Harbour road']))
  })

  it('finds a run by its session, number, state or error', async () => {
    setup({ runs: [run(8, 'complete', { session_id: 4 }), run(7, 'failed', { error_msg: 'CUDA out of memory' }), run(6, 'complete')] })
    await screen.findByText('North field')
    const field = screen.getByRole('searchbox', { name: 'Search runs' })
    for (const [words, found] of [['north', 'Run 8'], ['run 6', 'Run 6'], ['out of memory', 'Run 7'], ['failed', 'Run 7']]) {
      await userEvent.clear(field)
      await userEvent.type(field, words!)
      const [row, ...others] = await rows()
      expect(nameOf(row!).textContent).toContain(found)
      expect(others).toEqual([])
    }
    await userEvent.clear(field)
    await userEvent.type(field, 'orchard')
    expect(screen.getByText('No run found for “orchard”.')).toBeTruthy()
  })

  it('can be narrowed to what runs, or to one way a run can end', async () => {
    setup({ runs: [run(8, 'running_remote', live), run(7, 'complete')] })
    await rows()
    const state = screen.getByRole<HTMLSelectElement>('combobox', { name: 'State' })
    expect([...state.options].map((option) => option.value)).toEqual(['', 'live', 'cancelled', 'complete', 'failed', 'archived'])
    await userEvent.selectOptions(state, 'live')
    expect((await rows()).map((row) => cells(row)[0])).toEqual(['25%, remote worker'])
    await userEvent.selectOptions(state, 'complete')
    expect((await rows()).map((row) => cells(row)[0])).toEqual(['Complete'])
    await userEvent.selectOptions(state, 'archived')
    expect(screen.getByText('No run found.')).toBeTruthy()
  })

  it('gets older runs when asked, and says so while a search may miss them', async () => {
    const { pages } = setup({ runs: Array.from({ length: 201 }, (_, i) => run(201 - i, 'complete', { session_id: i === 200 ? 4 : 3 })) })
    await waitFor(() => expect(document.querySelectorAll('.fm-run')).toHaveLength(200))
    await userEvent.type(screen.getByRole('searchbox'), 'north')
    expect(screen.getByText('No run found for “north”. Older runs are not on this list yet.')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Show older runs' }))
    expect(await names()).toEqual(['North field'])
    expect(screen.queryByRole('button', { name: 'Show older runs' })).toBeNull()
    expect(pages).toEqual(['/jobs/?skip=0&limit=200', '/jobs/?skip=200&limit=200'])
  })

  it('says where to start without a run, and still shows this computer', async () => {
    setup({ runs: [] })
    expect(await screen.findByText('No run yet. Runs start in Reconstruct.')).toBeTruthy()
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(await screen.findByRole('heading', { name: 'This computer' })).toBeTruthy()
  })

  it('says when it could not be read', async () => {
    mockApi((url) => (url === '/system/resources' ? jsonResponse(computer) : jsonResponse({ detail: 'no' }, 404)))
    renderWithQuery(<JobsTab />)
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load every run.')
    expect(screen.queryByText(/No run yet/)).toBeNull()
  })
})

describe('a run', () => {
  it('opens by keyboard to the whole error, its log and its session', async () => {
    setup({ runs: [run(8, 'complete'), failed], lines: ['10:00:00 COLMAP: starting'] })
    const name = nameOf((await rows())[1]!)
    expect(name.getAttribute('aria-expanded')).toBe('false')
    name.focus()
    await userEvent.keyboard('{Enter}')
    expect(name.getAttribute('aria-expanded')).toBe('true')
    const details = document.getElementById(name.getAttribute('aria-controls')!)!
    expect(within(details).getByRole('region', { name: 'What went wrong' }).textContent).toBe(longError)
    expect(await within(details).findByText('Show log (1 line)')).toBeTruthy()

    await userEvent.click(within(details).getByRole('button', { name: 'Open this session' }))
    expect(useMapStore.getState()).toMatchObject({ selectedSessionId: 3, requestedTab: 'overview' })

    name.focus()
    await userEvent.keyboard(' ')
    expect(screen.queryByRole('region', { name: 'What went wrong' })).toBeNull()
  })

  it('is open at first only if it is the last one that ended, and failed', async () => {
    setup({ runs: [run(9, 'running_colmap', live), run(8, 'failed'), run(7, 'failed')] })
    expect((await rows()).map((row) => nameOf(row).getAttribute('aria-expanded'))).toEqual(['false', 'true', 'false'])
    expect(screen.getByText('No reason was recorded.')).toBeTruthy()
    expect(await screen.findByText('No log was saved for this run.')).toBeTruthy()
  })

  it('starts again once on a double click, and shows the new run', async () => {
    const { posts } = setup()
    expect(await screen.findByText('The same preset and 40 photos, with your current Settings.')).toBeTruthy()
    await userEvent.dblClick(screen.getByRole('button', { name: 'Start again' }))
    await waitFor(async () => expect(nameOf((await rows())[0]!).textContent).toContain('Run 6, quick'))
    expect(posts).toEqual([{ confirm: true }])
    expect(useToast.getState().toasts.map((toast) => toast.message)).toEqual(['Run 6 started'])
  })

  it('gives the reason instead of the button when it cannot start again', async () => {
    setup({ plan: { allowed: false, reason: '1 of its 40 photos was deleted.', preset: 'quick', photo_count: 39 } })
    expect(await screen.findByText('1 of its 40 photos was deleted.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Start again' })).toBeNull()
  })

  it('shows its settings, and nothing to start again, when it is complete', async () => {
    const settings = { splat_backend: 'metal_msplat', iterations: 2400, max_gaussians: 350000 }
    setup({ runs: [run(8, 'complete', { effective_splat_settings: settings as Job['effective_splat_settings'] })] })
    await userEvent.click(nameOf((await rows())[0]!))
    expect(screen.getByText('Settings: msplat, 2,400 iterations, at most 350,000 Gaussians.')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'What went wrong' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Start again' })).toBeNull()
  })

  it('shows its step and its log while it runs, and the log can be filtered', async () => {
    setup({ runs: [run(7, 'running_gsplat', { ...live, step: 'iter 775/1250' })], lines: ['matching', 'mapping'] })
    await userEvent.click(nameOf((await rows())[0]!))
    expect(screen.getByText('Iteration 775 of 1250')).toBeTruthy()
    await userEvent.click(screen.getByText('Show log'))
    expect(await screen.findByText('Hide log (2 lines)')).toBeTruthy()
    const log = screen.getByRole('region', { name: 'Log of run 7' })
    expect(log.textContent).toBe('matching\nmapping')
    await userEvent.type(screen.getByRole('textbox', { name: 'Filter the log' }), 'mapp')
    expect(log.textContent).toBe('mapping')
    expect(screen.getByRole('button', { name: 'Copy filtered' })).toBeTruthy()
  })
})

it('says when a run could only place the photos', () => {
  expect(settingsLine({ splat_backend: null, iterations: 1000, max_gaussians: 350000 }))
    .toBe('Camera positions only: no splat trainer was found.')
})
