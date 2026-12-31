import { useQuery } from '@tanstack/react-query'
import type { Footprint } from '../../../types/api'
import { get } from '../../../shared/api/client'

const LIVE_POLL_MS = 1500

interface UseFootprintsOptions {
  /** While a session's import goes on: ask again and again, each time only for the
      new footprints, so the map fills up as photos come in (#361). */
  live?: boolean
}

export function useFootprints(sessionId: number | null, { live = false }: UseFootprintsOptions = {}) {
  return useQuery<Footprint[]>({
    queryKey: ['footprints', sessionId],
    queryFn: async ({ client, queryKey }) => {
      const state = client.getQueryState<Footprint[]>(queryKey)
      // The end of an import asks for all of them again. What is known comes from the stored
      // list: an answer that was overtaken by another request adds nothing to it.
      const known = (live && !state?.isInvalidated && state?.data) || []
      const last = known.reduce((max, { id }) => Math.max(max, id), 0)
      const more = await get<Footprint[]>(`/footprints?session_id=${sessionId}${last ? `&since_id=${last}` : ''}`)
      return known.length ? [...known, ...more] : more
    },
    enabled: sessionId !== null,
    staleTime: live ? 0 : 30_000,
    refetchInterval: live ? LIVE_POLL_MS : false,
  })
}
