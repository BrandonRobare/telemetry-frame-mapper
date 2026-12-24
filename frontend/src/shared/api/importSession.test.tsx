// level: component; area: ingest-import
import { afterEach, expect, it, vi } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useImportSession } from './mutations'

afterEach(() => vi.unstubAllGlobals())

function Import() {
  const { mutate } = useImportSession()
  return <button onClick={() => mutate({ folder_path: '/photos', name: 'Roof', project_id: null })}>go</button>
}

it('refreshes the session once its import is done', async () => {
  mockApi((url) =>
    jsonResponse(url.endsWith('/progress') ? { processed: 2, total: 2, status: 'done' } : { id: 4, name: 'Roof' }),
  )
  const { client } = renderWithQuery(<Import />)
  client.setQueryData(['session', 4], { photo_count: 0 })
  client.setQueryData(['session', 4, 'preflight'], { safe_to_reconstruct: 'no' })

  await userEvent.click(screen.getByText('go'))

  await waitFor(() => expect(client.getQueryState(['session', 4])?.isInvalidated).toBe(true))
  expect(client.getQueryState(['session', 4, 'preflight'])?.isInvalidated).toBe(true)
})
