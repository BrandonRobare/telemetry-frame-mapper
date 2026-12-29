// @vitest-environment jsdom
import userEvent from '@testing-library/user-event'
import { cleanup, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../../shared/stores/mapStore'
import ReconstructTab from './ReconstructTab'

vi.mock('../../shared/api/reconstructionStatusEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/api/reconstructionStatusEvents')>()),
  useReconstructionStatusEvents: () => undefined,
}))

const failed = {
  id: 5, session_id: 42, source_session_ids: null, sessions_left_out: [], status: 'failed', preset: 'quick',
  progress_pct: 25, step: 'failed', frames_used: 40, started_at: null, completed_at: null, error_msg: 'No initial pair',
}

function show({ colmap = true, splat = true, remote = false, jobs = [] as object[], short = null as object | null } = {}) {
  useMapStore.setState({ selectedProjectId: null, selectedSessionId: 42 })
  const posts: string[] = []
  mockApi((url, init) => {
    if (init?.method === 'POST') posts.push(url)
    if (url === '/system/resources') {
      return jsonResponse({
        colmap_available: colmap, remote_worker_enabled: remote, workflows: [],
        accelerator: { splat_backend_available: splat },
        tools: [{ key: 'colmap', install_commands: { macos: 'brew install colmap' } }],
      })
    }
    if (url === '/jobs/') return jsonResponse(jobs)
    if (url === '/sessions') return jsonResponse([{ id: 42, name: 'Site A' }])
    if (url === '/target-areas/') return jsonResponse([])
    if (url.startsWith('/reconstruction/frame-selection/')) return jsonResponse({ image_ids: [] })
    if (url.startsWith('/reconstruction/photo-sizes')) {
      return jsonResponse({ total: 240, left_out: 0, memory_short: url.endsWith('preset=full') ? short : null })
    }
    if (url.endsWith('/restart-plan')) return jsonResponse({ allowed: true, reason: null, preset: 'quick', photo_count: 40 })
    if (url.startsWith('/reconstruction/5/log')) return jsonResponse({ lines: ['mapper: no pair'] })
    if (init?.method === 'POST') return jsonResponse({ id: 6 })
    return new Response('nope', { status: 404 })
  })
  renderWithQuery(<ReconstructTab />)
  return posts
}

const start = () => screen.findByRole<HTMLButtonElement>('button', { name: 'Start Reconstruction' })
const describedBy = (button: HTMLElement) =>
  document.getElementById(button.getAttribute('aria-describedby')!)?.textContent

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedSessionId: null }) })

describe('what Start will give', () => {
  it('blocks a run that cannot finish and says how to fix it', async () => {
    show({ colmap: false })
    await screen.findByText(/Cannot start: COLMAP not found/)
    const button = await start()
    expect(button.disabled).toBe(true)
    expect(describedBy(button)).toBe('Cannot start: COLMAP not found. Install it with:brew install colmap')
  })

  it.each([
    [{}, /^Will produce a 3D scene/],
    [{ splat: false }, /^Camera positions only: no splat trainer found/],
    [{ colmap: false, splat: false, remote: true }, /^Runs on your remote worker/],
  ])('says it and starts: %o', async (setup, text) => {
    const posts = show(setup)
    await screen.findByText(text)
    const button = await start()
    expect(describedBy(button)).toMatch(text)
    await userEvent.click(button)
    await waitFor(() => expect(posts).toEqual(['/reconstruction/start']))
  })

  it('warns when the pictures of the chosen preset leave too little memory', async () => {
    show({ short: { needed_gb: 28.4, total_gb: 16 } })
    await start()
    expect(screen.queryByText(/Too little memory for these pictures/)).toBeNull()
    await userEvent.click(screen.getByRole('radio', { name: /Full/ }))
    expect((await screen.findByText(/Too little memory for these pictures/)).textContent).toMatch(/28 GB for them alone.* 16 GB for everything.*Quick preset/)
  })
})

describe('after a failure', () => {
  it('reaches Start again, the error and the log by keyboard', async () => {
    const posts = show({ jobs: [failed] })
    const again = await screen.findByRole('button', { name: 'Start again' })
    const log = await screen.findByText('Show log (1 lines)')
    const reached: (Element | null)[] = []
    for (let i = 0; i < 12; i += 1) { await userEvent.tab(); reached.push(document.activeElement) }
    expect(reached).toContain(again)
    expect(reached).toContain(screen.getByRole('region', { name: 'Error of job #5' }))
    expect(reached).toContain(log)
    again.focus()
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(posts).toEqual(['/reconstruction/5/restart']))
  })

  it('does not start again without COLMAP, or offer an older failure', async () => {
    show({ colmap: false, jobs: [failed] })
    const again = await screen.findByRole<HTMLButtonElement>('button', { name: 'Start again' })
    await waitFor(() => expect(again.disabled).toBe(true))
    expect(describedBy(again)).toMatch(/COLMAP not found/)
    cleanup()
    show({ jobs: [failed, { ...failed, id: 6, status: 'complete' }] })
    await screen.findByText('#6')
    expect(screen.queryByRole('heading', { name: /failed/ })).toBeNull()
  })
})
