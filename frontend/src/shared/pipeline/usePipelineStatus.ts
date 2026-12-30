import { useQuery } from '@tanstack/react-query'
import type { FlythroughStatus, Job, MeshStatus, OrthoStatus, PreflightQualityReport, SessionProgress } from '../../types/api'
import { get } from '../api/client'
import { isLiveReconstructionStatus } from '../api/reconstructionStatusEvents'
import { isLiveImportStatus, useSessionProgress } from '../api/useSessionProgress'
import { useSession } from '../../features/map/hooks/useSession'
import { useCoverageResult } from '../../features/map/hooks/useCoverageResult'
import { useSystemResources } from '../../features/splat/queries'
import { useTeslaCapture, useTeslaDrives } from '../../features/tesla/useTeslaCapture'
import { useTeslaScenes, type TeslaScene } from '../../features/tesla/useTeslaScenes'
import { useSourceOf } from './useSessionSource'
import { isLiveJobStatus, runName, runTitle } from '../jobs/status'
import { deriveSessionState, lastRun, latestScene, sessionCondition, type CaptureSource, type PipelineStage, type SessionStatus, type StageKey, type StageState } from './stages'

/** A run of a flight or a scene build of a drive, in the same words. */
export interface SessionRun {
  id: number
  /** "Run 4" */
  title: string
  /** "Run 4, quick" */
  name: string
  status: string
  live: boolean
  failed: boolean
  error: string | null
  picture: string | null
  /** How many pictures a drive's scene was built from. */
  pictures: number | null
}

export interface PipelineStatus extends Omit<SessionStatus, 'stages'> {
  session: ReturnType<typeof useSession>['data']
  coverage: ReturnType<typeof useCoverageResult>['data']
  source: CaptureSource
  /** The newest run that still counts. null: none. undefined: not loaded. */
  run: SessionRun | null | undefined
  /** The newest run that left a 3D scene. */
  scene: SessionRun | null
  /** What has been made of that scene. */
  exported: string[]
  /** The minutes of an inspected drive, and how many of them have every camera. */
  minutes: { total: number; complete: number } | null
  states: Record<StageKey, StageState>
  /** The current stage, or null once the session is finished. */
  activeStage: PipelineStage | null
  /** The import that goes on, if there is one. */
  importing: SessionProgress | null
  /** What the session has come to, for the bar: "Scene ready", "Training, 62%". */
  condition: string
  failed: boolean
  sessionFailed: boolean
  readFailed: boolean
  /** Whole-pipeline completion, 0..100. */
  progress: number
}

/* Which of orthomosaic, mesh and flythrough exist of the scene. Same keys as the
   Export tab and the viewer, asked once: those screens do the polling. */
function useExported(reconstructionId: number | null): string[] {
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
  const states = { orthomosaic: ortho?.ortho_status, mesh: mesh?.mesh_status, flythrough: flythrough?.flythrough_status }
  return Object.entries(states).flatMap(([name, state]) => (state === 'complete' ? [name] : []))
}

const ofFlight = (job: Job): SessionRun => ({
  id: job.id, title: runTitle(job.id), name: runName(job), status: job.status,
  live: isLiveReconstructionStatus(job.status), failed: job.status === 'failed',
  error: job.error_msg, picture: job.picture, pictures: null,
})

const ofDrive = (scene: TeslaScene): SessionRun => ({
  id: scene.id, title: `Scene ${scene.id}`, name: `Scene ${scene.id}`, status: scene.state,
  live: isLiveJobStatus(scene.state), failed: scene.state === 'failed' || scene.state === 'interrupted',
  error: scene.error, picture: scene.picture, pictures: scene.pictures,
})

/* The one place screens get a session's state from. react-query dedupes the
   shared keys, so several callers cost no extra requests. */
export function usePipelineStatus(sessionId: number | null): PipelineStatus {
  const { data: session, isLoadingError: sessionFailed } = useSession(sessionId)
  const { data: coverage, isLoadingError: coverageFailed } = useCoverageResult(sessionId)
  const known = useSourceOf(sessionId)
  const source = known ?? 'drone'
  // The photos are counted when an import ends.
  const { data: progress } = useSessionProgress(known === 'drone' && session?.photo_count === 0 ? sessionId : null)
  const importing = progress && isLiveImportStatus(progress.status) ? progress : null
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
  const flightScene = latestScene(sessionJobs ?? [])
  // Under the session's key, so refreshing the session refreshes the verdict too.
  // It compares photos, so skip it once a scene makes the answer irrelevant.
  const { data: preflight, isLoadingError: preflightFailed } = useQuery<PreflightQualityReport>({
    queryKey: ['session', sessionId, 'preflight'],
    queryFn: () => get<PreflightQualityReport>(`/reconstruction/preflight/${sessionId}`),
    enabled: sessionId !== null && known === 'drone' && sessionJobs !== undefined && !flightScene,
    staleTime: 30_000,
  })
  const { data: tools } = useSystemResources()

  const exported = useExported(flightScene?.id ?? null)

  const { stages, ...status } = deriveSessionState({
    source,
    session: sessionId === null ? null : session,
    importing,
    jobs: sessionJobs,
    coverage,
    preflight,
    tools,
    exported: exported.length > 0,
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

  const runs = source === 'tesla' ? scenes?.map(ofDrive) : sessionJobs?.map(ofFlight)
  const scene = source === 'tesla' ? runs?.find((r) => r.status === 'complete') : flightScene && ofFlight(flightScene)

  return {
    ...status,
    session,
    importing,
    coverage,
    source,
    run: runs && (lastRun(runs) ?? null),
    scene: scene ?? null,
    exported,
    minutes: found?.manifest_state === 'ready' ? { total: found.total_groups, complete: found.complete_groups } : null,
    states: stages,
    activeStage,
    condition: readFailed ? 'Could not load' : sessionCondition({
      source,
      session: sessionId === null ? null : session,
      importing,
      runs: source === 'tesla' ? scenes?.map((s) => ({ ...s, status: s.state })) : sessionJobs,
    }),
    sessionFailed,
    readFailed: readFailed || coverageFailed || (source !== 'tesla' && !flightScene && preflightFailed),
    failed: status.state === 'failed',
    progress: Math.round((done / status.stageList.length) * 100),
  }
}
