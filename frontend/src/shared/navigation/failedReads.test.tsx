// level: component; area: frontend-shared
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Shell from './Shell'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../stores/mapStore'

vi.mock('../../features/hero/ReconstructionLogo3D', () => ({ default: () => null }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
  window.history.replaceState(null, '', '/')
  useMapStore.setState({ selectedSessionId: null, selectedProjectId: null })
})

it.each([
  ['overview', '/projects'],
  ['projects', '/projects'],
  ['overview&session=4', '/sessions/4'],
])('retries %s when %s fails without claiming the collection is empty', async (address, failing) => {
  window.history.replaceState(null, '', '/?tab=' + address)
  const session = { id: 4, name: 'Survey', photo_count: 12, usable_count: 11, project_id: 2 }
  let down = true
  mockApi((url) => {
    if (down && url === failing) return jsonResponse({}, 503)
    if (url === '/projects') return jsonResponse([{ id: 2, name: 'North' }])
    if (url.endsWith('/sessions')) return jsonResponse([session])
    if (url === '/sessions/4') return jsonResponse(session)
    if (url === '/jobs/') return jsonResponse([])
    return jsonResponse(null)
  })
  renderWithQuery(<Shell />)
  const retry = await screen.findByRole('button', { name: 'Try again' })
  expect(screen.queryByText(/No session (yet|selected)/)).toBeNull()
  down = false
  await userEvent.click(retry)
  if (address === 'projects') await screen.findByRole('button', { name: /^Survey/ })
  else await screen.findByText('Session · Survey')
})
