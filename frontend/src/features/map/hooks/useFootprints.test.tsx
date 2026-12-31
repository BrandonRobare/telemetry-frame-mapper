// level: component; area: flight-log-gps
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import { jsonResponse, mockApi, renderWithQuery } from '../../../test/api'
import { useFootprints } from './useFootprints'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const KEY = { queryKey: ['footprints', 4] }

function Outlines({ live }: { live: boolean }) {
  return <p>{useFootprints(4, { live }).data?.map((footprint) => footprint.id).join()}</p>
}

/** Every request, to be answered when the test says so. */
function requests() {
  const asked: { url: string; answer: (...ids: number[]) => void }[] = []
  mockApi((url) => new Promise((resolve) => {
    asked.push({ url, answer: (...ids) => resolve(jsonResponse(ids.map((id) => ({ id })))) })
  }))
  return asked
}

it('asks only for the new ones while an import goes on', async () => {
  const asked = requests()
  const { client } = renderWithQuery(<Outlines live />)
  asked[0]!.answer(1, 2)
  await screen.findByText('1,2')
  void client.refetchQueries(KEY)
  await waitFor(() => expect(asked[1]?.url).toBe('/footprints?session_id=4&since_id=2'))
  asked[1]!.answer(3)
  await screen.findByText('1,2,3')
})

it('has each one once when the import ends while a request is on its way', async () => {
  const asked = requests()
  const { client } = renderWithQuery(<Outlines live />)
  asked[0]!.answer(1, 2)
  await screen.findByText('1,2')
  void client.refetchQueries(KEY)
  await waitFor(() => expect(asked).toHaveLength(2))
  void client.invalidateQueries(KEY)
  await waitFor(() => expect(asked[2]?.url).toBe('/footprints?session_id=4'))
  asked[1]!.answer(3, 4)
  asked[2]!.answer(1, 2, 3, 4)
  await screen.findByText('1,2,3,4')
})
