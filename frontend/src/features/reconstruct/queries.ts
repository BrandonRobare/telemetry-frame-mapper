import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import { runTitle } from '../../shared/jobs/status'
import type { PreflightQualityReport, QualityScorecard, Reconstruction, TargetAreaOut } from '../../types/api'
import type { components } from '../../types/api.generated'
import { useSessions } from '../sessions/useSessions'

type PhotoSizes = components['schemas']['PhotoSizesOut']
type QueueEntry = components['schemas']['QueueEntry']
type Diagnostics = components['schemas']['ReconstructionDiagnosticsOut']

export type Preset = 'quick' | 'full'

/** The photos that a run started now would use, and what their sizes mean for it. */
export function usePhotosToUse(sessionIds: number[], targetAreaId: number | null, preset: Preset | undefined) {
  const params = new URLSearchParams(sessionIds.map((id) => ['session_ids', String(id)]))
  if (preset) params.set('preset', preset)
  if (targetAreaId !== null) params.set('target_area_id', String(targetAreaId))
  return useQuery<PhotoSizes>({
    queryKey: ['photo-sizes', params.toString()],
    queryFn: () => get<PhotoSizes>(`/reconstruction/photo-sizes?${params}`),
    enabled: preset !== undefined,
  })
}

export function useTargetAreas() {
  return useQuery<Pick<TargetAreaOut, 'id' | 'name'>[]>({
    queryKey: ['target-areas'],
    queryFn: () => get('/target-areas/'),
  })
}

export function usePreflightReport(sessionId: number) {
  return useQuery<PreflightQualityReport>({
    queryKey: ['session', sessionId, 'preflight'],
    queryFn: () => get<PreflightQualityReport>(`/reconstruction/preflight/${sessionId}`),
  })
}

/** The photos a run was started with. The session's may have changed since. */
export function useRunPhotos(runId: number | null) {
  return useQuery<number[]>({
    queryKey: ['run-photos', runId],
    queryFn: () => get<number[]>(`/reconstruction/${runId}/photos`),
    enabled: runId !== null,
    staleTime: Infinity,
  })
}

/** "69 of 71", known once a run has aligned its photos. */
export function usePlaced(runId: number, aligned: boolean) {
  // Not the key of a finished run's details: this answer has no result yet.
  return useQuery<Reconstruction, Error, string | null>({
    queryKey: ['placed-so-far', runId],
    queryFn: () => get<Reconstruction>(`/reconstruction/${runId}/status`),
    select: ({ frames_registered: placed, frames_used: used }) => (placed == null ? null : `${placed} of ${used}`),
    enabled: aligned,
    staleTime: Infinity,
  }).data ?? null
}

export function useScorecard(runId: number, finished: boolean) {
  return useQuery<QualityScorecard>({
    queryKey: ['quality-scorecard', runId],
    queryFn: () => get<QualityScorecard>(`/reconstruction/${runId}/quality-scorecard`),
    enabled: finished,
  })
}

/** Which photos a run placed. The server reads it from a large file. */
export function useDiagnostics(runId: number) {
  return useQuery<Diagnostics>({
    queryKey: ['placed-photos', runId],
    queryFn: () => get<Diagnostics>(`/reconstruction/${runId}/diagnostics`),
    staleTime: Infinity,
  })
}

/* What else needs the graphics card. Only one of them is worked on at a time. */
const WORK: Partial<Record<string, string>> = {
  reconstruction: '', mesh_export: 'the mesh of ', flythrough_render: 'the flythrough of ', semantic_labeling: 'the labels of ',
}

/** What a queued run waits for, in a sentence. undefined: not known yet. */
export function useWaitsFor(waiting: boolean): string | undefined {
  const { data: running } = useQuery<QueueEntry[]>({
    queryKey: ['queue-running'],
    queryFn: () => get<QueueEntry[]>('/jobs/queue?status=running&limit=200'),
    enabled: waiting,
    refetchInterval: 3000,
  })
  const work = running?.find(({ job_type }) => job_type in WORK || job_type === 'tesla_scene')
  const runId = work && work.job_type !== 'tesla_scene' ? work.target_id : null
  const { data: run } = useQuery<Reconstruction>({
    queryKey: ['run-in-work', runId],
    queryFn: () => get<Reconstruction>(`/reconstruction/${runId}/status`),
    enabled: runId !== null,
  })
  const { data: sessions } = useSessions(null, { enabled: waiting })
  if (!running) return undefined
  if (!work) return 'Starts in a moment.'
  const session = sessions?.find((s) => s.id === (runId === null ? work.target_id : run?.session_id))
  const what = runId === null ? 'the scene of a drive' : WORK[work.job_type] + runTitle(runId).toLowerCase()
  return `Waits for ${what}${session ? ` (${session.name})` : ''} to finish.`
}
