// level: component; area: coverage-planning
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import MobileQuickCheck from './MobileQuickCheck'
import { asksForRuns, jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../../shared/stores/mapStore'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedSessionId: null }) })

it('auto-selects a session and updates its status and jobs when the operator changes selection', async () => {
  const sessions = [{ id: 1, name: 'North', photo_count: 20, usable_count: 18 }, { id: 2, name: 'South', photo_count: 42, usable_count: 38 }]
  mockApi((url) => {
    if (url === '/sessions') return jsonResponse(sessions)
    if (url === '/sessions/1' || url === '/sessions/2') return jsonResponse(sessions[Number(url.slice(-1)) - 1])
    if (url.endsWith('/quick-report')) return jsonResponse(null)
    if (url.startsWith('/coverage/results')) return jsonResponse(null)
    if (asksForRuns(url)) return jsonResponse([{ id: 8, session_id: 2, status: 'failed', preset: 'quick', progress_pct: 25, step: 'Alignment failed', started_at: null }])
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<MobileQuickCheck />)
  const picker = await screen.findByRole('combobox', { name: 'Session' })
  await waitFor(() => expect(useMapStore.getState().selectedSessionId).toBe(1))
  expect(await screen.findByText('20')).toBeTruthy()
  await userEvent.selectOptions(picker, '2')
  expect(useMapStore.getState().selectedSessionId).toBe(2)
  expect(await screen.findByText('42')).toBeTruthy()
  const runs = await screen.findByRole('region', { name: 'Runs of this session' })
  expect(await within(runs).findByText('Failed')).toBeTruthy()
  expect(within(runs).getByText('Run 8, quick')).toBeTruthy()
  expect(screen.getByRole('region', { name: 'Session status' }).textContent).toContain('Step 3 of 6 · Failed')
  expect(screen.getByRole('link', { name: 'Full app' }).getAttribute('href')).toBe('/')
})

it('promises no time remaining for a job that failed', async () => {
  const job = {
    id: 9, session_id: 1, status: 'failed', progress_pct: 25, step: 'Alignment failed',
    started_at: new Date(Date.now() - 600_000).toISOString(),
  }
  mockApi((url) => {
    if (url === '/sessions') return jsonResponse([{ id: 1, name: 'North' }])
    if (asksForRuns(url)) return jsonResponse([job])
    if (url === '/sessions/1') return jsonResponse({ id: 1, name: 'North', photo_count: 1, usable_count: 1 })
    return jsonResponse(null)
  })
  renderWithQuery(<MobileQuickCheck />)
  expect(await screen.findByText(/Alignment failed/)).toBeTruthy()
  expect(screen.queryByText(/remaining/)).toBeNull()
})

it('finds the runs of a session behind 50 newer ones, and names the session of a run elsewhere', async () => {
  const run = (id: number, session_id: number, over: object) => ({ id, session_id, preset: 'quick', status: 'complete', progress_pct: 100, step: 'complete', ...over })
  const sessions = [{ id: 1, name: 'North', photo_count: 20, usable_count: 18 }, { id: 2, name: 'South', photo_count: 42, usable_count: 38 }]
  mockApi((url) => {
    if (url === '/sessions') return jsonResponse(sessions)
    if (url === '/sessions/1') return jsonResponse(sessions[0])
    if (url === '/jobs/') return jsonResponse([run(99, 2, { preset: 'full', status: 'running_gsplat', progress_pct: 62, step: 'training 775/1250' }), run(98, 2, {})])
    if (url.startsWith('/jobs/?session_id=1&')) return jsonResponse([run(4, 1, {})])
    return jsonResponse(null)
  })
  renderWithQuery(<MobileQuickCheck />)
  const own = await screen.findByRole('region', { name: 'Runs of this session' })
  expect(within(own).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Run 4, quickComplete'])
  const others = await screen.findByRole('region', { name: 'In other sessions' })
  expect(within(others).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Run 99, fullTrainingSouth62% · Iteration 775 of 1250'])
})
