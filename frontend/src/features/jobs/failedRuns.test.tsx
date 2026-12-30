// @vitest-environment jsdom
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import JobsTab from './JobsTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../../shared/stores/mapStore'
import type { Job } from '../../types/api'

vi.mock('../../shared/api/reconstructionStatusEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/api/reconstructionStatusEvents')>()),
  useReconstructionStatusEvents: () => undefined,
}))

const longError = `COLMAP mapper failed: ${'no initial image pair found. '.repeat(40)}END`

const failed: Job = {
  id: 5, type: 'reconstruction', session_id: 3, source_session_ids: null, sessions_left_out: [], status: 'failed',
  preset: 'quick', progress_pct: 25, step: 'mapping', frames_used: 40,
  started_at: '2026-08-12T00:00:00Z', completed_at: '2026-08-12T00:10:00Z',
  error_msg: longError, effective_splat_settings: null, picture: null,
}

const resources = {
  cpu_pct: 0, ram_used_gb: 0, ram_total_gb: 1, disk_used_gb: 0, disk_total_gb: 1,
  accelerator: { kind: 'cpu', device: 'cpu', description: 'CPU', splat_backend: null },
  tools: [], workflows: [],
}

interface Setup {
  jobs?: Job[]
  lines?: string[]
  plan?: object
}

function setup({ jobs = [failed], lines = [], plan }: Setup = {}) {
  let listed = jobs
  const posts: unknown[] = []
  mockApi((url, init) => {
    if (url.startsWith('/jobs/?')) return jsonResponse(listed)
    if (url === '/system/resources') return jsonResponse(resources)
    if (url === '/sessions') return jsonResponse([{ id: 3, name: 'North field' }])
    if (url.startsWith('/reconstruction/5/log')) return jsonResponse({ lines })
    if (url === '/reconstruction/5/restart-plan') {
      return jsonResponse(plan ?? { allowed: true, reason: null, preset: 'quick', photo_count: 40 })
    }
    if (url === '/reconstruction/5/restart') {
      posts.push(JSON.parse(init!.body as string))
      const run = { ...failed, id: 6, status: 'pending' as const, error_msg: null, progress_pct: 0 }
      listed = [run, ...listed]
      return jsonResponse(run)
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<JobsTab />)
  return { posts }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useMapStore.setState({ selectedSessionId: null, requestedTab: null })
})

async function expand() {
  const toggle = await screen.findByRole('button', { name: 'Details for job #5' })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  toggle.focus()
  await userEvent.keyboard('{Enter}')
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  return toggle
}

const isBefore = (a: Element, b: Element) =>
  Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)

describe('Activity order', () => {
  it('lists active jobs, then history, then system health', async () => {
    setup({ jobs: [{ ...failed, id: 7, status: 'running_colmap' }, failed] })
    const active = await screen.findByRole('heading', { name: 'Active (1)' })
    const history = screen.getByRole('heading', { name: 'History' })
    const health = await screen.findByRole('heading', { name: 'System Health' })
    expect(isBefore(active, history)).toBe(true)
    expect(isBefore(history, health)).toBe(true)
  })

  it('keeps System Health when there are no jobs', async () => {
    setup({ jobs: [] })
    expect(await screen.findByRole('heading', { name: 'System Health' })).toBeTruthy()
  })
})

describe('a failed job', () => {
  it('opens by keyboard to the whole error, its saved log and its session', async () => {
    setup({ lines: ['10:00:00 COLMAP: starting'] })
    const toggle = await expand()

    const error = screen.getByTestId('run-error')
    expect(error.textContent).toBe(longError)
    expect(error.style.whiteSpace).toBe('pre-wrap')
    expect(error.style.textOverflow).toBe('')
    expect(await screen.findByText('Show log (1 lines)')).toBeTruthy()

    await userEvent.click(await screen.findByRole('button', { name: 'North field' }))
    expect(useMapStore.getState().selectedSessionId).toBe(3)
    expect(useMapStore.getState().requestedTab).toBe('overview')

    toggle.focus()
    await userEvent.keyboard(' ')
    expect(screen.queryByTestId('run-error')).toBeNull()
  })

  it('says when no log was saved', async () => {
    setup()
    await expand()
    expect(await screen.findByText('No log was saved for this run.')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Job #5 log' })).toBeNull()
  })

  it('starts again once on a double click and shows the new run', async () => {
    const { posts } = setup()
    await expand()
    expect(await screen.findByText(/Same photos and preset, with your current Settings\./)).toBeTruthy()

    await userEvent.dblClick(screen.getByRole('button', { name: 'Start again' }))

    expect(await screen.findByRole('progressbar', { name: 'Job #6 progress' })).toBeTruthy()
    await waitFor(() => expect(posts).toEqual([{ confirm: true }]))
  })

  it('gives the reason instead of the button when it cannot start again', async () => {
    setup({ plan: { allowed: false, reason: '1 of its 40 photos was deleted.', preset: 'quick', photo_count: 39 } })
    await expand()
    expect(await screen.findByText('1 of its 40 photos was deleted.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Start again' })).toBeNull()
  })

  it('offers no details or restart on a complete job', async () => {
    setup({ jobs: [{ ...failed, status: 'complete', error_msg: null }] })
    await screen.findByRole('table')
    expect(screen.queryByRole('button', { name: /Details for job/ })).toBeNull()
  })
})
