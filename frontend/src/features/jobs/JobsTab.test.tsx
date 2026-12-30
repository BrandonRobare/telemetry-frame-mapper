// @vitest-environment jsdom
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import JobsTab from './JobsTab'
import { formatEffectiveSplatSettings, formatInstallCommands } from './systemHealth'
import { ErrorBoundary } from '../../ErrorBoundary'
import type { Job, SystemResources } from '../../types/api'

vi.mock('../../shared/api/reconstructionStatusEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/api/reconstructionStatusEvents')>()),
  useReconstructionStatusEvents: () => undefined,
}))

const resources: SystemResources = {
  cpu_pct: 0,
  ram_used_gb: 0,
  ram_total_gb: 1,
  disk_used_gb: 0,
  disk_total_gb: 1,
  disk_io_mbps: null,
  gpu_pct: null,
  vram_used_gb: null,
  vram_total_gb: null,
  gpu_name: null,
  accelerator: {
    kind: 'cpu',
    device: 'cpu',
    description: 'CPU',
    splat_backend: null,
    splat_backend_available: false,
  },
  colmap_capabilities: {},
  splat_transform_available: false,
  colmap_available: false,
  remote_worker_enabled: false,
  tools: [],
  workflows: [],
}

const cancellingJob: Job = {
  id: 654,
  type: 'reconstruction',
  session_id: 12,
  source_session_ids: null, sessions_left_out: [],
  status: 'cancelling',
  preset: 'balanced',
  progress_pct: 42,
  step: 'Stopping reconstruction',
  frames_used: 120,
  started_at: '2026-08-12T00:00:00Z',
  completed_at: null,
  error_msg: null,
  effective_splat_settings: null, picture: null,
}

/** 25 finished jobs, newest id first — the order `/jobs/` returns them in. */
const historyFixture: Job[] = Array.from({ length: 25 }, (_, index) => {
  const id = 25 - index
  return {
    ...cancellingJob,
    id,
    session_id: id,
    status: id % 2 === 0 ? 'complete' : 'failed',
    step: 'Finished',
    completed_at: '2026-08-12T00:10:00Z',
    error_msg: id === 12 ? 'CUDA out of memory' : null,
  }
})

/** Stand-in for `GET /jobs/`: honours skip/limit/status the way the router does. */
function paginatedJobs(url: string): Job[] {
  const query = new URLSearchParams(url.slice(url.indexOf('?') + 1))
  const skip = Number(query.get('skip'))
  const limit = Number(query.get('limit'))
  // backend/routers/jobs.py declares limit as Query(50, ge=1, le=200).
  if (limit > 200) throw new Error(`limit=${limit} exceeds the backend maximum of 200`)
  const status = query.get('status')
  const matching = status ? historyFixture.filter((job) => job.status === status) : historyFixture
  return matching.slice(skip, skip + limit)
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function renderJobsTab() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <JobsTab />
      </QueryClientProvider>
    </ErrorBoundary>,
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('JobsTab system accelerator', () => {
  it('formats a single platform install as a runnable command', () => {
    expect(formatInstallCommands({})).toBe('')
    expect(formatInstallCommands({ macos: 'uv pip install torch torchvision' })).toBe(
      'uv pip install torch torchvision',
    )
  })

  it.each([
    ['cuda', 'cuda', 'NVIDIA RTX', 'cuda_gsplat', true, 'NVIDIA RTX · cuda · CUDA gsplat ready'],
    ['metal', 'mps', 'Apple Metal', 'metal_msplat', true, 'Apple Metal · mps · Metal msplat ready'],
    ['cpu', 'cpu', 'CPU', null, false, 'CPU · cpu · No splat backend'],
  ] as const)(
    'renders %s hardware truthfully',
    async (
      kind: 'cuda' | 'metal' | 'cpu',
      device: 'cuda' | 'mps' | 'cpu',
      description: string,
      backend: 'cuda_gsplat' | 'metal_msplat' | null,
      available: boolean,
      expected: string,
    ) => {
      const systemResources: SystemResources = {
        ...resources,
        accelerator: {
          kind,
          device,
          description,
          splat_backend: backend,
          splat_backend_available: available,
        },
      }
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url.startsWith('/jobs/?')) return jsonResponse([])
        if (url === '/system/resources') return jsonResponse(systemResources)
        throw new Error(`Unexpected request: ${url}`)
      }))

      renderJobsTab()

      expect(await screen.findByText(expected)).toBeTruthy()
    },
  )

  it('shows unsupported guidance without an empty copy action', async () => {
    const systemResources: SystemResources = {
      ...resources,
      accelerator: {
        kind: 'metal', device: 'mps', description: 'Apple Metal',
        splat_backend: 'metal_msplat', splat_backend_available: true,
      },
      tools: [{
        key: 'gsplat', label: 'gsplat', available: false, path: null, version: null,
        install_commands: {},
        install_hint: 'gsplat is CUDA-only; Apple-Silicon splat training uses msplat.',
        error: 'gsplat is not installed',
      }],
    }
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/jobs/?')) return jsonResponse([])
      if (url === '/system/resources') return jsonResponse(systemResources)
      throw new Error(`Unexpected request: ${url}`)
    }))

    renderJobsTab()

    const hint = await screen.findByText(/gsplat is CUDA-only/)
    // A hint can hold a web address longer than the card; it has to break.
    expect(hint.parentElement!.style.overflowWrap).toBe('anywhere')
    expect(screen.queryByRole('button', { name: 'Copy install' })).toBeNull()
  })
})


describe('JobsTab reconstruction statuses', () => {
  it('says where to start when there are no jobs', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      jsonResponse(url.includes('/system/') ? resources : [])))
    renderJobsTab()
    expect(await screen.findByText('No jobs yet. Start a reconstruction from Reconstruct.')).toBeTruthy()
  })

  it('renders CPU fallback as COLMAP-only rather than CUDA', () => {
    expect(formatEffectiveSplatSettings({
      splat_backend: null,
      iterations: 1000,
      max_gaussians: 350000,
    })).toBe('COLMAP only · no splat training backend')
  })

  it('renders the effective splat settings recorded for the job', async () => {
    const settingsJob: Job = {
      ...cancellingJob,
      id: 820,
      effective_splat_settings: {
        preset: 'quick',
        accelerator_kind: 'metal',
        device: 'mps',
        splat_backend: 'metal_msplat',
        iterations: 2400,
        max_gaussians: 350000,
        sh_degree: 1,
        downscale_factor: 4,
        refine_start_iter: 300,
        refine_stop_iter: 800,
        refine_every: 100,
        reset_every: 2401,
        eval_every: 250,
        eval_views: 4,
        ssim_lambda: 0.2,
        init_opacity: 0.1,
        sh_warmup_every: 500,
        benchmark_heldout_split: false,
        benchmark_test_every: 8,
        background_color: null,
      },
    }
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/jobs/?')) return jsonResponse([settingsJob])
      if (url === '/system/resources') return jsonResponse(resources)
      throw new Error(`Unexpected request: ${url}`)
    }))

    renderJobsTab()

    expect(await screen.findByText('Metal msplat · 2,400 iterations · 350,000 Gaussian cap')).toBeTruthy()
  })

  it('renders a cancelling job in the Active list without firing the root ErrorBoundary', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/jobs/?')) return jsonResponse([cancellingJob])
      if (url === '/system/resources') return jsonResponse(resources)
      throw new Error(`Unexpected request: ${url}`)
    }))

    renderJobsTab()

    expect(await screen.findByText('Cancelling')).toBeTruthy()
    expect(screen.getByText('Active (1)')).toBeTruthy()
    expect(screen.queryByText('Render error. Check console for details')).toBeNull()
  })

  it('offers every finished status in the History filter, and no live one', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/jobs/?')) return jsonResponse([cancellingJob])
      if (url === '/system/resources') return jsonResponse(resources)
      throw new Error(`Unexpected request: ${url}`)
    }))

    renderJobsTab()

    const filter = await screen.findByLabelText<HTMLSelectElement>('Filter job history by status')
    expect([...filter.options].map((option) => option.value).sort()).toEqual(
      ['all', 'archived', 'cancelled', 'complete', 'failed']
    )
  })

  it('renders a running_remote job in the Active list, not History', async () => {
    const remoteJob: Job = { ...cancellingJob, id: 900, status: 'running_remote', step: 'Remote worker: training' }
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/jobs/?')) return jsonResponse([remoteJob])
      if (url === '/system/resources') return jsonResponse(resources)
      throw new Error(`Unexpected request: ${url}`)
    }))

    renderJobsTab()

    expect(await screen.findByText('Remote')).toBeTruthy()
    expect(screen.getByText('Active (1)')).toBeTruthy()
    expect(screen.queryByText('Render error. Check console for details')).toBeNull()
  })

  it('renders an unrecognized status as its raw label instead of crashing', async () => {
    const unknownStatusJob = { ...cancellingJob, id: 655, status: 'waiting_for_operator' } as unknown as Job
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/jobs/?')) return jsonResponse([unknownStatusJob])
      if (url === '/system/resources') return jsonResponse(resources)
      throw new Error(`Unexpected request: ${url}`)
    }))

    renderJobsTab()

    expect(await screen.findByText('waiting_for_operator')).toBeTruthy()
    expect(screen.queryByText('Render error. Check console for details')).toBeNull()
  })
})

describe('JobsTab history search', () => {
  function renderWithHistory() {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/jobs/?')) return jsonResponse(paginatedJobs(url))
      if (url === '/system/resources') return jsonResponse(resources)
      throw new Error(`Unexpected request: ${url}`)
    }))
    renderJobsTab()
  }

  async function search(needle: string) {
    const input = await screen.findByLabelText('Search job history')
    await userEvent.clear(input)
    await userEvent.type(input, needle)
  }

  it('matches a job that is not on the loaded page', async () => {
    renderWithHistory()
    // Job 12 is the 14th row, so page 1 never contains it.
    expect(await screen.findByRole('table')).toBeTruthy()
    expect(screen.queryByText('CUDA out of memory')).toBeNull()

    await search('CUDA out of memory')

    expect(await screen.findByText('CUDA out of memory')).toBeTruthy()
  })

  it('keeps a full page of rows while a search is active', async () => {
    renderWithHistory()
    expect(await screen.findByRole('table')).toBeTruthy()

    // 13 of the 25 jobs failed, so a search for them fills page 1 and spills onto page 2.
    await search('failed')

    // header + 10 jobs
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(11))
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Page 2')).toBeTruthy()
    // header + the remaining 3
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(4))
  })
})

describe('JobsTab shared controls', () => {
  it('names the progress bar, history table and log', async () => {
    const running: Job = { ...cancellingJob, id: 7, status: 'running_colmap', progress_pct: 42 }
    const finished: Job = { ...cancellingJob, id: 6, status: 'complete' }
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/jobs/?')) return jsonResponse([running, finished])
      if (url === '/system/resources') return jsonResponse(resources)
      if (url.startsWith('/reconstruction/7/log')) return jsonResponse({ lines: ['matching', 'mapping'] })
      throw new Error(`Unexpected request: ${url}`)
    }))

    renderJobsTab()

    const bar = await screen.findByRole('progressbar', { name: 'Job #7 progress' })
    expect(bar.getAttribute('aria-valuenow')).toBe('42')
    expect(screen.getByRole('table', { name: 'Job history' })).toBeTruthy()

    await userEvent.click(screen.getByText('Show log (0 lines)'))
    expect(await screen.findByText('Hide log (2 lines)')).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Job #7 log' }).textContent).toBe('matching\nmapping')

    await userEvent.type(screen.getByRole('textbox', { name: 'Filter reconstruction log' }), 'mapp')
    expect(screen.getByRole('region', { name: 'Job #7 log' }).textContent).toBe('mapping')
    expect(screen.getByRole('button', { name: 'Copy filtered' })).toBeTruthy()
  })

  it('says in words whether a workflow can run', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/jobs/?')) return jsonResponse([])
      if (url === '/system/resources') {
        return jsonResponse({
          ...resources,
          workflows: [
            { key: 'a', label: 'Geotagging', available: true, missing: [] },
            { key: 'b', label: 'Training', available: false, missing: ['torch', 'gsplat'] },
          ],
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }))

    renderJobsTab()

    expect(await screen.findByText('Geotagging: ready')).toBeTruthy()
    expect(screen.getByText('Training: 2 missing').getAttribute('title')).toBe('Missing: torch, gsplat')
  })
})
