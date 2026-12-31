// level: component; area: frontend-shared
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import MenuSessions from './MenuSessions'
import { useMapStore } from '../stores/mapStore'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { listed } from '../../test/sessions'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState(useMapStore.getInitialState()) })

function show(status = 200) {
  useMapStore.setState({ selectedProjectId: 1, selectedSessionId: 4 })
  const onSelect = vi.fn()
  mockApi((url) => (url === '/projects/1/sessions'
    ? jsonResponse([listed(4, 'Roof', { state: 'ready', picture: '/images/7/thumb' }), listed(5, 'Yard', { state: 'failed' })], status)
    : jsonResponse(null)))
  renderWithQuery(<MenuSessions onSelect={onSelect} />)
  return onSelect
}

it('shows each session of the project with its picture and state, and opens the chosen one', async () => {
  const onSelect = show()
  const roof = await screen.findByRole('button', { name: /^Roof ?Open now$/, current: true })
  expect(roof.querySelector('img')?.getAttribute('src')).toBe('/images/7/thumb')
  await userEvent.click(screen.getByRole('button', { name: /^Yard ?Last run failed$/ }))
  expect(useMapStore.getState().selectedSessionId).toBe(5)
  expect(onSelect).toHaveBeenCalledExactlyOnceWith('overview')
})

it('leads to the search on Projects', async () => {
  const onSelect = show()
  await userEvent.click(screen.getByRole('button', { name: 'Search sessions' }))
  expect(onSelect).toHaveBeenCalledExactlyOnceWith('projects')
  expect(useMapStore.getState().searching).toBe(true)
})

it('says so when the sessions cannot be read', async () => {
  show(404)
  expect(await screen.findByText(/Could not load the sessions/)).toBeTruthy()
})
