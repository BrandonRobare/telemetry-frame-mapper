// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { queryClient as appClient } from '../../shared/api/queryClient'
import ReconstructTab from './ReconstructTab'
import { describeMissing } from './describeMissing'
import { useMapStore } from '../../shared/stores/mapStore'
import type { Job } from '../../types/api'

vi.mock('../../shared/api/reconstructionStatusEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/api/reconstructionStatusEvents')>()),
  useReconstructionStatusEvents: () => undefined,
}))

const remoteJob: Job = {
  id: 900,
  type: 'reconstruction',
    effective_splat_settings: null,
  session_id: 42,
  source_session_ids: null, sessions_left_out: [],
  status: 'running_remote',
  preset: 'full',
  progress_pct: 37,
  step: 'Remote worker: training',
  frames_used: 210,
  started_at: '2026-08-25T00:00:00Z',
  completed_at: null,
  error_msg: null,
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function renderReconstructTab() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <ReconstructTab />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useMapStore.setState({ selectedProjectId: null, selectedSessionId: null })
})

describe('ReconstructTab with a remote-worker reconstruction', () => {
  it('treats running_remote as a live job: progress card, Cancel, and start blocked', async () => {
    useMapStore.setState({ selectedProjectId: null, selectedSessionId: 42 })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/jobs/') return jsonResponse([remoteJob])
      if (url === '/sessions') return jsonResponse([{ id: 42, name: 'Site A' }])
      if (url === '/target-areas/') return jsonResponse([])
      if (url.startsWith('/reconstruction/frame-selection/')) return jsonResponse({ image_ids: [1, 2] })
      // Preflight is not what this test is about; let it 404 so the card stays hidden.
      if (url.startsWith('/reconstruction/preflight/')) return new Response('nope', { status: 404 })
      throw new Error(`Unexpected request: ${url}`)
    }))

    renderReconstructTab()

    // Progress card for the live remote job.
    expect(await screen.findByText(/Reconstruction #900/)).toBeTruthy()
    expect(screen.getByText('Remote worker: training')).toBeTruthy()
    // Cancel button is offered.
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
    // Second start is blocked, not re-enabled.
    const start = screen.getByRole('button', { name: 'Reconstruction already in progress' })
    expect((start as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Start Reconstruction' })).toBeNull()
  })
})

describe('ReconstructTab cancel confirmation', () => {
  async function openCancelDialog() {
    useMapStore.setState({ selectedProjectId: null, selectedSessionId: 42 })
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
      if (url === '/jobs/') return jsonResponse([remoteJob])
      if (url === '/sessions') return jsonResponse([{ id: 42, name: 'Site A' }])
      if (url === '/target-areas/') return jsonResponse([])
      if (url.startsWith('/reconstruction/frame-selection/')) return jsonResponse({ image_ids: [1, 2] })
      if (url === '/reconstruction/900/cancel') return jsonResponse({})
      return new Response('nope', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    renderReconstructTab()
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('alertdialog', { name: 'Cancel this reconstruction?' })).toBeTruthy()
    const cancelCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/reconstruction/900/cancel')
    expect(cancelCalls()).toHaveLength(0)
    return cancelCalls
  }

  it('keeps the job running when the operator backs out', async () => {
    const cancelCalls = await openCancelDialog()
    await userEvent.click(screen.getByRole('button', { name: 'Keep running' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(cancelCalls()).toHaveLength(0)
  })

  it('sends POST /cancel only after confirmation', async () => {
    const cancelCalls = await openCancelDialog()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel reconstruction' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await waitFor(() => expect(cancelCalls()).toHaveLength(1))
    expect(cancelCalls()[0]![1]).toMatchObject({ method: 'POST' })
  })
})

describe('ReconstructTab start settings', () => {
  it('groups the preset radios and labels the target area, in single and merge mode', async () => {
    useMapStore.setState({ selectedProjectId: null, selectedSessionId: 42 })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/jobs/') return jsonResponse([])
      if (url === '/sessions') return jsonResponse([{ id: 42, name: 'Site A' }])
      if (url === '/target-areas/') return jsonResponse([{ id: 3, name: 'Roof' }])
      if (url.startsWith('/reconstruction/frame-selection/')) return jsonResponse({ image_ids: [1, 2] })
      return new Response('nope', { status: 404 })
    }))
    renderReconstructTab()

    async function chooseAndCheck() {
      const preset = screen.getByRole('group', { name: 'Preset' })
      const full = within(preset).getByRole<HTMLInputElement>('radio', { name: 'Full: best quality, slower' })
      await userEvent.click(full)
      expect(full.checked).toBe(true)
      const area = screen.getByRole<HTMLSelectElement>('combobox', {
        name: 'Target area (optional, crops images to polygon before COLMAP)',
      })
      await screen.findByRole('option', { name: 'Roof' })
      await userEvent.selectOptions(area, '3')
      expect(area.value).toBe('3')
    }

    await screen.findByRole('button', { name: 'Start Reconstruction' })
    await chooseAndCheck()

    await userEvent.click(screen.getByRole('checkbox', { name: /merge/i }))
    await chooseAndCheck()
  })
})

describe('ReconstructTab result links', () => {
  async function renderWith(job: Partial<Job>) {
    useMapStore.setState({ selectedProjectId: null, selectedSessionId: 42 })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/jobs/') return jsonResponse([{ ...remoteJob, progress_pct: 100, ...job }])
      if (url === '/sessions') return jsonResponse([{ id: 42, name: 'Site A' }])
      if (url === '/target-areas/') return jsonResponse([])
      if (url.startsWith('/reconstruction/frame-selection/')) return jsonResponse({ image_ids: [] })
      return new Response('nope', { status: 404 })
    }))
    renderReconstructTab()
    await screen.findByText('#900')
  }

  it.each([
    ['failed', 'mapping'],
    ['cancelled', 'cancelled'],
    ['complete', 'colmap_only'],
    ['archived', 'done'],
  ] as const)('offers no result for a %s run at %s', async (status, step) => {
    await renderWith({ status, step })
    expect(screen.queryByRole('button', { name: /View result/ })).toBeNull()
    expect(screen.queryByRole('link', { name: /Download/ })).toBeNull()
  })

  it('opens the quality report and works out the accuracy of control points', async () => {
    await renderWith({ status: 'complete', step: 'done' })
    await userEvent.click(screen.getByRole('button', { name: /Quality report/ }))
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/reconstruction/900/quality-scorecard', expect.anything()))
    await userEvent.click(screen.getByRole('button', { name: /GCP accuracy/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Compute GCP RMSE' }))
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/georeferencing/sessions/42/accuracy-report', expect.objectContaining({ method: 'POST' })))
  })

  it('offers the result of a run that left a scene', async () => {
    await renderWith({ status: 'complete', step: 'done' })
    expect(screen.getByRole('button', { name: /View result/ })).toBeTruthy()
    expect(screen.getByRole('link', { name: /Download/ })).toBeTruthy()
  })
})

it('loads runs and starts one immediately while the browser is offline', async () => {
  useMapStore.setState({ selectedSessionId: 42 })
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/sessions') return jsonResponse([{ id: 42, name: 'Site A' }])
    if (url.startsWith('/reconstruction/frame-selection/')) return jsonResponse({ image_ids: [] })
    if (init?.method === 'POST') return jsonResponse({ id: 7 })
    return jsonResponse(url.startsWith('/reconstruction/preflight/') ? null : [])
  })
  vi.stubGlobal('fetch', fetchMock)
  appClient.mount()
  try {
    window.dispatchEvent(new Event('offline'))
    expect(onlineManager.isOnline()).toBe(false)
    render(<QueryClientProvider client={appClient}><ReconstructTab /></QueryClientProvider>)
    await screen.findByText('No reconstructions yet.')
    expect(fetchMock.mock.calls.some(([url]) => url === '/jobs/')).toBe(true)
    await userEvent.click(screen.getByRole('button', { name: 'Start Reconstruction' }))
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url, init]) =>
      url === '/reconstruction/start' && init?.method === 'POST')).toHaveLength(1))
  } finally {
    cleanup()
    appClient.clear()
    appClient.unmount()
    onlineManager.setOnline(true)
  }
})

describe('photos left out of a run', () => {
  const session = (total: number, placed: number, gap: [number, string, string] | null, name = 'Site A') => ({
    session_id: 42, name, total, placed,
    longest_gap: gap && { count: gap[0], first: gap[1], last: gap[2] },
  })

  it('tells a missing block from misses that are spread out', () => {
    expect(describeMissing(session(240, 218, [22, 'a.jpg', 'b.jpg']))).toMatch(/22 in a row are missing, a\.jpg to b\.jpg/)
    expect(describeMissing(session(240, 218, [2, 'a.jpg', 'b.jpg']))).toMatch(/spread out, at most 2 in a row/)
    expect(describeMissing(session(9, 6, [3, 'a.jpg', 'c.jpg']))).toMatch(/3 in a row are missing/)
    expect(describeMissing(session(9, 8, [1, 'a.jpg', 'a.jpg']))).toBe('8 of 9 photos placed. Missing: a.jpg.')
    expect(describeMissing(session(9, 0, [9, 'a.jpg', 'i.jpg']))).toBe('none of 9 photos placed')
    expect(describeMissing(session(9, 9, null))).toBe('all 9 photos placed')
  })

  function show(job: Partial<Job> | null, diagnostics: unknown = {}) {
    useMapStore.setState({ selectedProjectId: null, selectedSessionId: 42 })
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/jobs/') return jsonResponse(job ? [{ ...remoteJob, step: 'done', status: 'complete', ...job }] : [])
      if (url === '/sessions') return jsonResponse([{ id: 42, name: 'Site A' }, { id: 43, name: 'Site B' }])
      if (url === '/target-areas/') return jsonResponse([])
      if (url.startsWith('/reconstruction/frame-selection/')) return jsonResponse({ image_ids: [] })
      if (url.startsWith('/reconstruction/photo-sizes')) {
        return jsonResponse({ total: 240, left_out: 38, kept_filename: 'DJI_0001.JPG', kept_width: 4000, kept_height: 3000 })
      }
      if (url === '/reconstruction/900/diagnostics') return jsonResponse(diagnostics)
      return new Response('nope', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    renderReconstructTab()
    return fetchMock
  }

  it('gives the count before Start, for one session and for a merge', async () => {
    const fetchMock = show(null)
    expect(await screen.findByText(/38 of 240 photos have another size and will be left out/)).toBeTruthy()
    await userEvent.click(screen.getByRole('checkbox', { name: /merge/i }))
    expect(screen.queryByText(/38 of 240/)).toBeNull()
    await userEvent.click(screen.getByRole('checkbox', { name: /Site A/ }))
    await userEvent.click(screen.getByRole('checkbox', { name: /Site B/ }))
    expect(await screen.findByText(/38 of 240/)).toBeTruthy()
    expect(fetchMock.mock.calls.map(([url]) => url)).toContain('/reconstruction/photo-sizes?session_ids=42&session_ids=43&preset=quick')
  })

  it('does not call a merge that lost a session complete', async () => {
    show({ source_session_ids: [42, 43], sessions_left_out: [43] }, {
      model_found: true, summary: {}, unregistered_images: [{ id: 5, filename: 'lost.jpg' }],
      sessions: [session(9, 9, null), session(1, 0, [1, 'lost.jpg', 'lost.jpg'], 'Site B')],
    })
    expect(await screen.findByText('Partly complete')).toBeTruthy()
    expect(screen.queryByText('Complete')).toBeNull()
    expect(await screen.findByText('Site B: none of 1 photos placed')).toBeTruthy()
    expect(screen.getByText('lost.jpg')).toBeTruthy()
  })

  it('says that the COLMAP folder is gone instead of 0 placed', async () => {
    show({}, {
      model_found: false, sessions: [], unregistered_images: [],
      summary: { frames_used: 240, registered_count: null },
    })
    expect(await screen.findByText(/COLMAP folder is not on this computer/)).toBeTruthy()
    expect(screen.queryByText(/ 0 /)).toBeNull()
  })
})
