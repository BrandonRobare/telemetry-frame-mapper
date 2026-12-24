// level: component; area: frontend-shared
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import OverviewTab from './OverviewTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { SESSION_CASES, sessionApi } from '../../test/sessionStates'
import { useMapStore } from '../../shared/stores/mapStore'

vi.mock('../hero/ReconstructionLogo3D', () => ({ default: () => <div data-testid="hero" /> }))
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedSessionId: null, requestedTab: null }) })

function show(name: string) {
  const testCase = SESSION_CASES.find((c) => c.name === name)!
  mockApi(sessionApi(testCase))
  useMapStore.setState({ selectedSessionId: testCase.inputs.session === null ? null : 4 })
  renderWithQuery(<OverviewTab />)
}

const best = () => screen.getByRole('region', { name: 'Best result' })

it.each([
  ['complete, nothing exported', '3D scene', 'Open 3D scene', 'splat'],
  ['ready to run', 'Map', 'Open map', 'map'],
  ['ready, frames without footprints', '32 frames', 'Open frames', 'review'],
  ['failed', 'Map', 'Open map', 'map'],
  ['no usable frames', '32 frames', 'Open frames', 'review'],
])('%s: shows the best result with one button that opens it', async (name, label, button, tab) => {
  show(name)
  await waitFor(() => expect(within(best()).getByText(label)).toBeTruthy())
  expect(within(best()).getAllByRole('button')).toHaveLength(1)
  await userEvent.click(within(best()).getByRole('button', { name: button }))
  expect(useMapStore.getState().requestedTab).toBe(tab)
  expect(screen.queryByTestId('hero')).toBeNull()
})

it.each(['training', 'failed', 'no usable frames'])('%s: puts the state and next step beside it', async (name) => {
  show(name)
  const expected = SESSION_CASES.find((c) => c.name === name)!.expected
  await waitFor(() => expect(within(best()).getByTestId('session-state').textContent).toBe(`${expected.label} · Next: ${expected.next}`))
})

it('shows only the last line of a long failure, where the cause is', async () => {
  const testCase = SESSION_CASES.find((c) => c.name === 'failed')!
  const api = sessionApi(testCase)
  const failed = { id: 9, session_id: 4, status: 'failed', error_msg: 'matching block 1\nmatching block 2\nno good initial pair\n' }
  mockApi((url) => (url.startsWith('/jobs/') ? jsonResponse([failed]) : api(url)))
  useMapStore.setState({ selectedSessionId: 4 })
  renderWithQuery(<OverviewTab />)
  expect(await within(best()).findByText('no good initial pair')).toBeTruthy()
  expect(within(best()).queryByText(/matching block/)).toBeNull()
})

it('does not claim there is nothing while the session is loading', async () => {
  show('session loading')
  expect(within(best()).getByText('Waiting for session data')).toBeTruthy()
  expect(within(best()).queryByText('Nothing yet')).toBeNull()
  expect(within(best()).queryByRole('button')).toBeNull()
})

it('shows the banner and nothing to open with no session', () => {
  show('no session')
  expect(within(best()).getByText('Nothing yet')).toBeTruthy()
  expect(within(best()).queryByRole('button')).toBeNull()
  expect(screen.getByTestId('hero')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Import a capture' })).toBeTruthy()
  expect(screen.getByText(/A capture becomes/)).toBeTruthy()
})
