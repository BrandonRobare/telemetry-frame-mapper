// level: component; area: frontend-shared
// A made-up Tesla session.
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Shell from './Shell'
import ExportTab from '../../features/export/ExportTab'
import ReconstructSection from '../../features/reconstruct/ReconstructSection'
import OverviewTab from '../../features/overview/OverviewTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../stores/mapStore'
import { useSettingsStore } from '../../features/settings/settingsStore'

vi.mock('../../features/hero/ReconstructionLogo3D', () => ({ default: () => null }))
vi.mock('../../features/tesla/ClipsTab', () => ({ default: () => <h1>Clips</h1> }))
vi.mock('../../features/tesla/TeslaRoute', () => ({ default: () => <h1>Route</h1> }))
vi.mock('../../features/splat/SplatViewerTab', () => ({ default: () => <h1>Scene</h1> }))
vi.mock('../../features/gps-sync/GpsSyncTab', () => ({ default: () => <h1>GPS Sync</h1> }))
vi.mock('../../features/map/MapTab', () => ({ default: () => <h1>Map</h1> }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useMapStore.setState({ selectedSessionId: null, selectedProjectId: null, requestedTab: null })
  useSettingsStore.setState({ lastActiveTab: null })
  localStorage.clear()
  window.history.replaceState(null, '', '/')
})

const SESSION = { id: 4, name: 'Drive', source: 'tesla', photo_count: 0, usable_count: 0, project_id: 1 }

function api() {
  mockApi((url) => {
    if (url === '/sessions/4') return jsonResponse(SESSION)
    if (url.startsWith('/sessions/4/tesla/capture')) return jsonResponse({
      inspection_state: 'complete', manifest_state: 'ready', digest: 'd', total_groups: 1, offset: 0, groups: [{}],
    })
    if (url.endsWith('/sessions')) return jsonResponse([SESSION])
    if (url === '/sessions/4/tesla/drives') return jsonResponse({ drives: [] })
    if (url === '/projects') return jsonResponse([{ id: 1, name: 'P' }])
    if (url === '/jobs/') return jsonResponse([])
    return jsonResponse(null)
  })
  useMapStore.setState({ selectedSessionId: 4, selectedProjectId: 1 })
}

it.each([
  ['?tab=gps-sync', 'Clips', 'view=frames'],
  ['?view=view', 'Scene', 'view=view'],
  ['?view=view&panel=route', 'Route', 'panel=route'],
])('opens a screen the source has for %s', async (address, heading, rewritten) => {
  window.history.replaceState(null, '', `/${address}&session=4&project=1`)
  api()
  renderWithQuery(<Shell />)
  expect(await screen.findByRole('heading', { level: 1, name: heading })).toBeTruthy()
  await waitFor(() => expect(window.location.search).toContain(rewritten))
  expect(window.location.search).not.toContain('gps-sync')
})

it('badges the session, names Clips and shows no drone-only control', async () => {
  window.history.replaceState(null, '', '/?view=overview&session=4&project=1')
  api()
  renderWithQuery(<Shell />)
  expect(await screen.findByText('Tesla Dashcam')).toBeTruthy()
  const sections = screen.getByRole('navigation', { name: 'Session' })
  expect(within(sections).getAllByRole('button').map((b) => b.textContent))
    .toEqual(['Overview', 'Clips', 'Reconstruct', 'View', 'Export'])
  await screen.findByRole('heading', { level: 2, name: 'The pipeline' })
  for (const name of ['Plan', 'GPS Sync']) {
    expect(within(screen.getByRole('main')).queryByRole('button', { name })).toBeNull()
  }
  const main = within(screen.getByRole('navigation', { name: 'Main' }))
  // Activity holds the jobs and Settings the storage screen.
  for (const name of ['Projects', 'Plan', 'Activity', 'Settings']) expect(main.getByRole('button', { name })).toBeTruthy()
  await userEvent.click(within(sections).getByRole('button', { name: 'Clips' }))
  expect(screen.queryByRole('group', { name: 'Clips views' })).toBeNull()
})

it('shows no photo or coverage figure in Overview', async () => {
  api()
  renderWithQuery(<OverviewTab />)
  expect(await screen.findByText('Inspected clips')).toBeTruthy()
  expect(screen.getByTestId('session-state').textContent).toBe('Inspect · Next: Look at the clips')
  for (const label of ['Frames', 'Usable', 'Coverage', 'Overlap']) expect(screen.queryByText(label)).toBeNull()
})

it('offers no export for a Tesla session', async () => {
  api()
  renderWithQuery(<ExportTab />)
  expect(await screen.findByText(/scenes cannot be exported yet/)).toBeTruthy()
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.queryByRole('link')).toBeNull()
})

it('shows the saved windows in Reconstruct, not the drone form', async () => {
  api()
  renderWithQuery(<ReconstructSection />)
  expect(await screen.findByText(/No window is saved yet/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Start Reconstruction' })).toBeNull()
})
