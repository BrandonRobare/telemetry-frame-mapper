// level: component; area: frontend-shared
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApplyFlightSync, useFlagImage, useGeneratePlan } from './mutations'
import { useToast } from '../hooks/useToast'
import { jsonResponse, mockApi } from '../../test/api'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('refreshes what each write changed', async () => {
  mockApi((url) => url.startsWith('/flight-logs/apply')
    ? jsonResponse({ applied: 3, newly_usable: 2 })
    : jsonResponse({ id: 3, session_id: 7 }))
  const client = new QueryClient()
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  const { result } = renderHook(
    () => ({ sync: useApplyFlightSync(), flag: useFlagImage(), plan: useGeneratePlan() }),
    { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> },
  )

  result.current.sync.mutate({ sessionId: 7, offsetS: 0, toleranceS: 1 })
  result.current.flag.mutate({ id: 3, flag: 'good' })
  result.current.plan.mutate({ target_area_id: 1, altitude_ft: 200, side_overlap_pct: 70, forward_overlap_pct: 80 })

  await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(6))
  expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual(expect.arrayContaining([
    ['sessions'], ['session', 7], ['footprints', 7], ['images', 7], ['plans'],
  ]))
  expect(useToast.getState().toasts.map((t) => t.message)).toContain('3 photos placed, 2 now usable')
  // Once for the flag and once for the positions a flight log adds.
  expect(invalidate.mock.calls.filter(([filters]) => filters?.queryKey?.[0] === 'images')).toHaveLength(2)
})
