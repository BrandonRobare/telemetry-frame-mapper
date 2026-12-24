// level: component; area: frontend-shared
// A made-up Tesla session: the API cannot describe one yet.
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

vi.mock('../pipeline/source', () => ({ sessionSource: () => 'tesla' }))
vi.mock('../../features/hero/ReconstructionLogo3D', () => ({ default: () => null }))
vi.mock('../../features/review/ReviewTab', () => ({ default: () => <h1>Review</h1> }))
vi.mock('../../features/splat/SplatViewerTab', () => ({ default: () => <h1>Splat Viewer</h1> }))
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

function api() {
  mockApi((url) => {
    if (url === '/sessions/4') return jsonResponse({ id: 4, name: 'Drive', photo_count: 6, usable_count: 6, project_id: 1 })
    if (url.startsWith('/sessions/4/quick-report')) return jsonResponse({
      safe_to_reconstruct: 'yes', score: 90, recommended_action: 'x', total_frames: 6, usable_frames: 6,
      gps_completeness_pct: 0, timestamp_completeness_pct: 100, blur_pct: 0, exposure_issue_pct: 0,
      estimated_overlap_pct: 60, warnings: [],
    })
    if (url.includes('sessions')) return jsonResponse(url.endsWith('progress') ? { status: 'unknown' } : [{ id: 4, name: 'Drive' }])
    if (url === '/projects') return jsonResponse([{ id: 1, name: 'P' }])
    if (url === '/jobs/') return jsonResponse([])
    if (url.startsWith('/images?')) return jsonResponse([])
    return jsonResponse(null)
  })
  useMapStore.setState({ selectedSessionId: 4, selectedProjectId: 1 })
}

it.each([
  ['?tab=gps-sync', 'Review', 'view=frames'],
  ['?view=view', 'Splat Viewer', 'view=view'],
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
  expect(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Plan' })).toBeTruthy()
  await userEvent.click(within(sections).getByRole('button', { name: 'Clips' }))
  expect(screen.queryByRole('group', { name: 'Clips views' })).toBeNull()
})

it('hides coverage and overlap in Overview', async () => {
  api()
  renderWithQuery(<OverviewTab />)
  expect(await screen.findByText('Post-landing QA')).toBeTruthy()
  expect(screen.queryByText('Coverage')).toBeNull()
  expect(screen.queryByText('Overlap')).toBeNull()
})

it('hides footprints, coverage and orthomosaics in Export', async () => {
  api()
  renderWithQuery(<ExportTab />)
  expect(await screen.findByText('Drive')).toBeTruthy()
  expect(screen.queryByText(/footprint|coverage|orthomosaic|orthophoto/i)).toBeNull()
  expect(await screen.findAllByText(/No frame in this session has a location/)).toHaveLength(2)
})

it('says the Tesla pipeline is not available in Reconstruct', async () => {
  api()
  renderWithQuery(<ReconstructSection />)
  expect(await screen.findByText(/Tesla pipeline is not available yet/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Start Reconstruction' })).toBeNull()
})
