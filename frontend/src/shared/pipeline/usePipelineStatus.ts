import { useQuery } from '@tanstack/react-query'
import type { FlythroughStatus, Job, MeshStatus, OrthoStatus, PreflightQualityReport } from '../../types/api'
import { get } from '../api/client'
import { isLiveReconstructionStatus } from '../api/reconstructionStatusEvents'
import { useSession } from '../../features/map/hooks/useSession'
import { useCoverageResult } from '../../features/map/hooks/useCoverageResult'
import { useSystemResources } from '../../features/splat/queries'
import { useTeslaCapture, useTeslaDrives } from '../../features/tesla/useTeslaCapture'
import { useTeslaScenes } from '../../features/tesla/useTeslaScenes'
import { useSourceOf } from './useSessionSource'
import { deriveSessionState, latestScene, sessionCondition, type CaptureSource, type PipelineStage, type SessionStatus, type StageKey, type StageState } from './stages'

export interface PipelineStatus extends Omit<SessionStatus, 'stages'> {
  session: ReturnType<typeof useSession>['data']
  coverage: ReturnType<typeof useCoverageResult>['data']
  source: CaptureSource
  /** The newest run or Tesla build. null: none. undefined: not loaded. */
  latest: { status: string; error_msg?: string | null } | null | undefined
  states: Record<StageKey, StageState>
  /** The current stage, or null once the session is finished. */
  activeStage: PipelineStage | null
  /** What the session has come to, for the bar: "Scene ready", "Training, 62%". */
  condition: string
  failed: boolean
  sessionFailed: boolean
  readFailed: boolean
  /** Whole-pipeline completion, 0..100. */
  progress: number
}

/* Whether an orthophoto, mesh or flythrough of the scene exists. Same keys as the
   Export tab and the viewer, asked once: those screens do the polling. */
function useExported(reconstructionId: number | null): boolean {
  const enabled = reconstructionId !== null
  const root = `/reconstruction/${reconstructionId}`
  const { data: ortho } = useQuery<OrthoStatus>({
    queryKey: ['ortho-status', reconstructionId],
    queryFn: () => get<OrthoStatus>(`${root}/ortho/status`),
    enabled,
  })
  const { data: mesh } = useQuery<MeshStatus>({
    queryKey: ['mesh-status', reconstructionId],
    queryFn: () => get<MeshStatus>(`${root}/mesh/status`),
    enabled,
  })
  const { data: flythrough } = useQuery<FlythroughStatus>({
    queryKey: ['flythrough-status', reconstructionId],
    queryFn: () => get<FlythroughStatus>(`${root}/flythrough/status`),
    enabled,
  })
  return [ortho?.ortho_status, mesh?.mesh_status, flythrough?.flythrough_status].includes('complete')
}

/* The one place screens get a session's state from. react-query dedupes the
   shared keys, so several callers cost no extra requests. */
export function usePipelineStatus(sessionId: number | null): PipelineStatus {
  const { data: session, isLoadingError: sessionFailed } = useSession(sessionId)
  const { data: coverage, isLoadingError: coverageFailed } = useCoverageResult(sessionId)
  const known = useSourceOf(sessionId)
  const source = known ?? 'drone'
  const capture = useTeslaCapture(known === 'tesla' ? sessionId : null)
  const found = capture.data?.pages[0]
  const drives = useTeslaDrives(
    known === 'tesla' ? sessionId : null,
    found?.manifest_state === 'ready' ? found.digest : null,
  )
  const { data: scenes, isLoadingError: scenesFailed } = useTeslaScenes(known === 'tesla' ? sessionId : null)
  const { data: jobs, isLoadingError: jobsFailed } = useQuery<Job[]>({
    queryKey: ['jobs'],
    queryFn: () => get<Job[]>('/jobs/'),
    refetchInterval: (q) => {
      const js = (q.state.data ?? []) as Job[]
      return js.some((j) => isLiveReconstructionStatus(j.status)) ? 3000 : false
    },
  })
  const sessionJobs = jobs?.filter((j) => j.session_id === sessionId).sort((a, b) => b.id - a.id)
  const scene = latestScene(sessionJobs ?? [])
  // Under the session's key, so refreshing the session refreshes the verdict too.
  // It compares photos, so skip it once a scene makes the answer irrelevant.
  const { data: preflight, isLoadingError: preflightFailed } = useQuery<PreflightQualityReport>({
    queryKey: ['session', sessionId, 'preflight'],
    queryFn: () => get<PreflightQualityReport>(`/reconstruction/preflight/${sessionId}`),
    enabled: sessionId !== null && known === 'drone' && sessionJobs !== undefined && !scene,
    staleTime: 30_000,
  })
  const { data: tools } = useSystemResources()

  const exported = useExported(scene?.id ?? null)

  const { stages, ...status } = deriveSessionState({
    source,
    session: sessionId === null ? null : session,
    jobs: sessionJobs,
    coverage,
    preflight,
    tools,
    exported,
    inspection: found
      ? found.inspection_state === 'complete' && found.manifest_state === 'inspect_again'
        ? 'inspect_again'
        : found.inspection_state
      : capture.isError ? 'unavailable' : undefined,
    drives: drives.data?.drives,
    scenes,
  })
  const readFailed = sessionFailed || (source === 'tesla' ? scenesFailed : jobsFailed)
  const activeStage =
    status.state === 'finished' ? null : status.stageList.find((s) => s.key === status.stage)!
  const done = status.stageList.filter((s) => stages[s.key] === 'done').length

  return {
    ...status,
    session,
    coverage,
    source,
    latest: source === 'tesla'
      ? scenes && (scenes[0] ? { status: scenes[0].state, error_msg: scenes[0].error } : null)
      : sessionJobs && (sessionJobs[0] ?? null),
    states: stages,
    activeStage,
    condition: readFailed ? 'Could not load' : sessionCondition({
      source,
      session: sessionId === null ? null : session,
      runs: source === 'tesla' ? scenes?.map((s) => ({ ...s, status: s.state })) : sessionJobs,
    }),
    sessionFailed,
    readFailed: readFailed || coverageFailed || (source !== 'tesla' && !scene && preflightFailed),
    failed: status.state === 'failed',
    progress: Math.round((done / status.stageList.length) * 100),
  }
}
