import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import { isLiveJobStatus } from '../../shared/jobs/status'
import type { components } from '../../types/api.generated'

export type TeslaScene = components['schemas']['TeslaSceneOut']

export const teslaScenesKey = (sessionId: number | null) => ['tesla-scenes', sessionId]

/** A Tesla session's scene builds, the newest first, polled while one runs. null asks nothing. */
export function useTeslaScenes(sessionId: number | null) {
  return useQuery({
    queryKey: teslaScenesKey(sessionId),
    queryFn: async () => (await get<{ scenes: TeslaScene[] }>(`/sessions/${sessionId}/tesla/scenes`)).scenes,
    enabled: sessionId !== null,
    refetchInterval: (query) => (query.state.data?.some((s) => isLiveJobStatus(s.state)) ? 2000 : false),
  })
}

/** What a build is doing, in words. */
export function buildStep(scene: Pick<TeslaScene, 'state' | 'step' | 'progress_pct'>): string {
  if (scene.state === 'pending') return 'Waiting for its turn.'
  return `${Math.round(scene.progress_pct)}% · ${scene.step ?? 'starting'}`
}

export type TeslaBuild = components['schemas']['QueueEntry']

/** The newest scene builds of every session, for Activity. */
export function useTeslaBuilds(enabled = true) {
  return useQuery({
    queryKey: ['tesla-builds'],
    queryFn: () => get<TeslaBuild[]>('/jobs/queue?job_type=tesla_scene&limit=200'),
    enabled,
    refetchInterval: (query) => (query.state.data?.some((b) => isLiveJobStatus(b.status)) ? 3000 : 30_000),
  })
}
