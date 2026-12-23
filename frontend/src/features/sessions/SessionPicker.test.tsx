// level: component; area: ingest-import
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import SessionPicker from './SessionPicker'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedProjectId: null, selectedSessionId: null }) })

it("drops another project's session when the project has none", async () => {
  useMapStore.setState({ selectedSessionId: 9 })
  mockApi(() => jsonResponse([]))
  renderWithQuery(<SessionPicker projectId={1} />)
  expect(await screen.findByText('Import your first session →')).toBeTruthy()
  await waitFor(() => expect(useMapStore.getState().selectedSessionId).toBeNull())
})

it('keeps the selection while the sessions are still loading', async () => {
  useMapStore.setState({ selectedSessionId: 9 })
  mockApi(() => new Promise<Response>(() => {}))
  renderWithQuery(<SessionPicker projectId={1} />)
  await Promise.resolve()
  expect(useMapStore.getState().selectedSessionId).toBe(9)
})
