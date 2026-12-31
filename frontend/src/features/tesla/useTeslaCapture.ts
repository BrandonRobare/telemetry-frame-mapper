import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import { countOf } from '../../shared/utils/count'
import { formatMoment } from '../../shared/utils/day'
import type { components } from '../../types/api.generated'

export type TeslaCapture = components['schemas']['TeslaCaptureOut']

export const ROLES = [
  ['front', 'Front'],
  ['back', 'Back'],
  ['left_repeater', 'Left repeater'],
  ['right_repeater', 'Right repeater'],
  ['left_pillar', 'Left pillar'],
  ['right_pillar', 'Right pillar'],
] as const

export const PAGE_SIZE = 50
export const teslaCaptureKey = (sessionId: number | null) => ['tesla-capture', sessionId]

export const isInspecting = (state: TeslaCapture['inspection_state'] | undefined) =>
  state === 'pending' || state === 'running'

/** A Tesla session's inspection and its minutes, polled while it runs. null asks nothing. */
export function useTeslaCapture(sessionId: number | null) {
  return useInfiniteQuery({
    queryKey: teslaCaptureKey(sessionId),
    queryFn: ({ pageParam }) =>
      get<TeslaCapture>(`/sessions/${sessionId}/tesla/capture?offset=${pageParam}&limit=${PAGE_SIZE}`),
    initialPageParam: 0,
    getNextPageParam: (last: TeslaCapture) => {
      const next = last.offset + (last.groups?.length ?? 0)
      return next < last.total_groups ? next : undefined
    },
    enabled: sessionId !== null,
    refetchInterval: (query) => (isInspecting(query.state.data?.pages[0]?.inspection_state) ? 2000 : false),
  })
}

export type TeslaDrive = components['schemas']['TeslaDriveOut']
export type TeslaTiming = components['schemas']['TeslaTimingOut']

export const teslaDrivesKey = (sessionId: number | null) => ['tesla-drives', sessionId]
export const teslaTimingKey = (sessionId: number, digest: string) => ['tesla-timing', sessionId, digest]

export const isMeasuring = (state: string | undefined) => state === 'pending' || state === 'running'

/** The drives of the inspected clips. `inspected` is the stored list's digest; null asks nothing. */
export function useTeslaDrives(sessionId: number | null, inspected: string | null | undefined) {
  return useQuery({
    queryKey: [...teslaDrivesKey(sessionId), inspected],
    queryFn: () => get<{ drives: TeslaDrive[] }>(`/sessions/${sessionId}/tesla/drives`),
    enabled: sessionId !== null && !!inspected,
    refetchInterval: (query) =>
      query.state.data?.drives.some((d) => isMeasuring(d.measurement_state)) ? 2000 : false,
  })
}

/** One drive's measurement, every minute of it, and its saved window. */
export function useTeslaTiming(sessionId: number, drive: TeslaDrive) {
  return useQuery({
    queryKey: teslaTimingKey(sessionId, drive.digest),
    queryFn: async () => {
      const at = `/sessions/${sessionId}/tesla/drives/${drive.digest}/timing?limit=100&offset=`
      const first = await get<TeslaTiming>(`${at}0`)
      const minutes = [...first.minutes]
      while (minutes.length < first.total_minutes) {
        const more = (await get<TeslaTiming>(`${at}${minutes.length}`)).minutes
        if (more.length === 0) break
        minutes.push(...more)
      }
      return { ...first, minutes }
    },
    refetchInterval: (query) =>
      isMeasuring(drive.measurement_state) || isMeasuring(query.state.data?.state) ? 2000 : false,
  })
}

export const driveName = (drive: TeslaDrive) =>
  [formatMoment(drive.start_time), countOf(drive.minutes, 'minute'), drive.event].filter(Boolean).join(', ')
