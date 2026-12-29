// level: component; area: platform-ops
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import OverviewTab from './OverviewTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../../shared/stores/mapStore'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedSessionId: null }) })

it('offers an import action when no session is selected', async () => {
  mockApi(() => jsonResponse([]))
  const onImport = vi.fn()
  renderWithQuery(<OverviewTab onImport={onImport} />)
  await userEvent.click(screen.getByRole('button', { name: 'Import a capture' }))
  expect(onImport).toHaveBeenCalledTimes(1)
  expect(screen.getByText('No session yet')).toBeTruthy()
})

it('renders selected session and coverage summary from API responses', async () => {
  useMapStore.setState({ selectedSessionId: 4 })
  mockApi((url) => {
    if (url === '/sessions/4') return jsonResponse({ id: 4, name: 'Field survey', photo_count: 42, usable_count: 38 })
    if (url === '/coverage/results?session_id=4') return jsonResponse({ coverage_pct: 87.4 })
    if (url === '/sessions/4/quick-report') return jsonResponse(null)
    if (url === '/jobs/') return jsonResponse([])
    throw new Error(`Unexpected request: ${url}`)
  })
  renderWithQuery(<OverviewTab />)
  expect(await screen.findByText('Session · Field survey')).toBeTruthy()
  expect(await screen.findByText('87%')).toBeTruthy()
  expect(screen.getByText('42')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Import a capture' })).toBeNull()
})

it('opens the import dialog from the import step', async () => {
  mockApi(() => jsonResponse([]))
  const onImport = vi.fn()
  renderWithQuery(<OverviewTab onImport={onImport} />)
  await userEvent.click(screen.getByRole('button', { name: 'Go to Import' }))
  await userEvent.click(screen.getByRole('button', { name: /^Import, Current —/ }))
  expect(onImport).toHaveBeenCalledTimes(2)
  expect(useMapStore.getState().requestedTab).toBeNull()
})

it('names a remote run as the mobile view does', async () => {
  useMapStore.setState({ selectedSessionId: 4 })
  mockApi((url) => {
    if (url === '/sessions/4') return jsonResponse({ id: 4, name: 'Roof', photo_count: 32, usable_count: 25 })
    if (url === '/jobs/') return jsonResponse([{ id: 3, session_id: 4, status: 'running_remote' }])
    return jsonResponse(null)
  })
  renderWithQuery(<OverviewTab />)
  expect(await screen.findByText('Remote worker')).toBeTruthy()
})

it('says the state of every step in a word', async () => {
  useMapStore.setState({ selectedSessionId: 4 })
  mockApi((url) => {
    if (url === '/sessions/4') return jsonResponse({ id: 4, name: 'Roof', photo_count: 32, usable_count: 25 })
    if (url === '/jobs/') return jsonResponse([{ id: 3, session_id: 4, status: 'failed' }])
    return jsonResponse(null)
  })
  renderWithQuery(<OverviewTab />)
  expect(await screen.findByRole('button', { name: /^Align, Failed —/ })).toBeTruthy()
  expect(screen.getByRole('button', { name: /^Import, Done —/ })).toBeTruthy()
  expect(screen.getByRole('button', { name: /^Export, Not started —/ })).toBeTruthy()
})

it('describes the step under the pointer', async () => {
  mockApi(() => jsonResponse([]))
  renderWithQuery(<OverviewTab />)
  await userEvent.hover(screen.getByRole('button', { name: /^Export,/ }))
  expect(screen.getByRole('button', { name: 'Go to Export' })).toBeTruthy()
})
