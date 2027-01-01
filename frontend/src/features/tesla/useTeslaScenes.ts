import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import { isLiveJobStatus, stepText } from '../../shared/jobs/status'
import { lower } from '../../shared/utils/capital'
import type { Session } from '../../types/api'
import type { components } from '../../types/api.generated'
import { stepList } from '../reconstruct/runSteps'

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

/** What a build is doing, in a few words. */
export function buildStep(scene: Pick<TeslaScene, 'state' | 'step' | 'progress_pct'>): string {
  if (scene.state === 'pending') return 'Waiting for its turn.'
  return `${Math.floor(scene.progress_pct)}%, ${lower(stepText(scene.step ?? 'starting'))}`
}

const BEFORE_TRAINING = ['reading the clips', 'following the car', 'preparing the pictures', 'taking out moving cars']

/** What a build does one after the other, and how far it is. */
export const buildSteps = ({ state, step }: Pick<TeslaScene, 'state' | 'step'>) => {
  const found = step === null ? 0 : BEFORE_TRAINING.indexOf(step)
  return stepList([
    ['Read', 'Reads the clips of all cameras', 'Clips read'],
    ['Follow', 'Works out the path of the car', 'Path of the car found'],
    ['Prepare', 'Chooses the pictures and takes out moving cars', 'Pictures ready'],
    ['Train', 'Builds the 3D scene from the pictures', ''],
    ['View', 'You can open the scene when it is ready', ''],
  ], state === 'pending' ? -1 : found < 0 ? 3 : Math.min(found, 2), step)
}

export const sceneViewKey = (sessionId: number, sceneId: number) => ['tesla-scene-view', sessionId, sceneId]

/** Where the car was in a finished scene, and what became of moving cars. */
export function useSceneView(sessionId: number, sceneId: number, enabled = true) {
  return useQuery({
    queryKey: sceneViewKey(sessionId, sceneId),
    queryFn: () => get<components['schemas']['TeslaSceneViewOut']>(`/sessions/${sessionId}/tesla/scenes/${sceneId}/view`),
    enabled,
    staleTime: Infinity, // a finished scene never changes
    retry: false,
  })
}

export type TeslaBuild = components['schemas']['QueueEntry']

/** Whether a drive's scene is what was built. Earlier versions kept the builds of deleted drives,
    and a later session can have got the number of such a drive. */
export const isBuildOf = (build: TeslaBuild, session: Pick<Session, 'id' | 'source' | 'imported_at'>) =>
  build.target_id === session.id && session.source === 'tesla'
  && !(Date.parse(build.created_at ?? '') < Date.parse(session.imported_at ?? ''))

/** The newest scene builds of every session, for Activity. */
export function useTeslaBuilds(enabled = true) {
  return useQuery({
    queryKey: ['tesla-builds'],
    queryFn: () => get<TeslaBuild[]>('/jobs/queue?job_type=tesla_scene&limit=200'),
    enabled,
    refetchInterval: (query) => (query.state.data?.some((b) => isLiveJobStatus(b.status)) ? 3000 : 30_000),
  })
}
