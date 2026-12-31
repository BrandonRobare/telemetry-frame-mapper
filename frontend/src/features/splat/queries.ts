import { useQuery } from '@tanstack/react-query'
import { apiUrl, get } from '../../shared/api/client'
import { isLiveReconstructionStatus } from '../../shared/api/reconstructionStatusEvents'
import { isLiveJobStatus } from '../../shared/jobs/status'
import type {
  Annotation, CoverageGapCell, FlythroughStatus, GeoTransform, Job, Reconstruction,
  SemanticStatus, SemanticSummary, SystemResources,
} from '../../types/api'
import type { SavedMeasurement } from './measureDrawing'
import type { SemanticOverlay, SemanticOverlayPoint } from './types'

/** Its own request: the newest runs of all sessions may not have one of this session. */
export function useAllJobsForSession(sessionId: number | null) {
  return useQuery<Job[]>({
    queryKey: ['jobs', 'session', sessionId],
    queryFn: () => get<Job[]>(`/jobs/?session_id=${sessionId}&limit=200`),
    enabled: sessionId !== null,
    refetchInterval: (query) => {
      const jobs = query.state.data ?? []
      const hasRunning = jobs.some((j) => isLiveReconstructionStatus(j.status))
      return hasRunning ? 2000 : 30_000
    },
  })
}

export function useGeoTransform(reconstructionId: number | null) {
  return useQuery<GeoTransform>({
    queryKey: ['geo-transform', reconstructionId],
    queryFn: () => get<GeoTransform>(`/reconstruction/${reconstructionId!}/geo-transform`),
    enabled: reconstructionId !== null,
    staleTime: Infinity,
  })
}

export function useReconstructionDetails(reconstructionId: number | null) {
  return useQuery<Reconstruction>({
    queryKey: ['reconstruction', 'details', reconstructionId],
    queryFn: () => get<Reconstruction>(`/reconstruction/${reconstructionId!}/status`),
    enabled: reconstructionId !== null,
    staleTime: Infinity,
  })
}

export function useCoverageGaps(reconstructionId: number | null, enabled: boolean) {
  return useQuery<CoverageGapCell[]>({
    queryKey: ['coverage-gaps', reconstructionId],
    queryFn: () => get<CoverageGapCell[]>(`/reconstruction/${reconstructionId!}/coverage-gaps`),
    enabled: reconstructionId !== null && enabled,
    staleTime: Infinity,
    retry: false,
  })
}

function parseSemanticOverlay(buffer: ArrayBuffer): SemanticOverlay {
  const view = new DataView(buffer)
  const count = view.getUint32(0, true)
  const xyzOffset = 4
  const labelOffset = xyzOffset + count * 3 * 4
  const points: SemanticOverlayPoint[] = []
  for (let i = 0; i < count; i += 1) {
    const base = xyzOffset + i * 12
    points.push({
      x: view.getFloat32(base, true),
      y: view.getFloat32(base + 4, true),
      z: view.getFloat32(base + 8, true),
      label: view.getUint8(labelOffset + i),
    })
  }
  return { points }
}

export function useSystemResources() {
  return useQuery<SystemResources>({
    queryKey: ['system-resources'],
    queryFn: () => get<SystemResources>('/system/resources'),
    staleTime: 30_000,
    // Start is blocked without COLMAP, so notice when it has been installed.
    refetchInterval: (query) => (query.state.data?.colmap_available === false ? 5000 : false),
  })
}

export function useSemanticStatus(reconstructionId: number | null) {
  return useQuery<SemanticStatus>({
    queryKey: ['semantic-status', reconstructionId],
    queryFn: () => get<SemanticStatus>(`/reconstruction/${reconstructionId!}/semantic-labels/status`),
    enabled: reconstructionId !== null,
    refetchInterval: (query) => {
      const status = query.state.data?.semantic_status
      return isLiveJobStatus(status) ? 2000 : false
    },
  })
}

export function useSemanticSummary(reconstructionId: number | null, enabled: boolean) {
  return useQuery<SemanticSummary>({
    queryKey: ['semantic-summary', reconstructionId, 'preview'],
    queryFn: () => get<SemanticSummary>(`/reconstruction/${reconstructionId!}/semantic-labels?lod=preview`),
    enabled: reconstructionId !== null && enabled,
    retry: false,
  })
}

export function useSemanticOverlay(reconstructionId: number | null, enabled: boolean) {
  return useQuery<SemanticOverlay>({
    queryKey: ['semantic-overlay', reconstructionId, 'preview'],
    queryFn: async () => {
      const res = await fetch(apiUrl(`/reconstruction/${reconstructionId!}/semantic-labels/overlay?lod=preview`), {
        credentials: 'include',
      })
      if (!res.ok) throw new Error(`Semantic overlay fetch failed: ${res.status}`)
      return parseSemanticOverlay(await res.arrayBuffer())
    },
    enabled: reconstructionId !== null && enabled,
    retry: false,
  })
}

export function useAnnotations(reconstructionId: number | null) {
  return useQuery<Annotation[]>({
    queryKey: ['annotations', reconstructionId],
    queryFn: () => get<Annotation[]>(`/reconstruction/${reconstructionId!}/annotations`),
    enabled: reconstructionId !== null,
    staleTime: 30_000,
  })
}

export function useMeasurements(reconstructionId: number | null) {
  return useQuery<SavedMeasurement[]>({
    queryKey: ['measurements', reconstructionId],
    queryFn: () => get<SavedMeasurement[]>(`/reconstruction/${reconstructionId!}/measurements`),
    enabled: reconstructionId !== null,
  })
}

export function useFlythroughStatus(reconstructionId: number | null) {
  return useQuery<FlythroughStatus>({
    queryKey: ['flythrough-status', reconstructionId],
    queryFn: () => get<FlythroughStatus>(`/reconstruction/${reconstructionId!}/flythrough/status`),
    enabled: reconstructionId !== null,
    refetchInterval: (query) => {
      const status = query.state.data?.flythrough_status
      return isLiveJobStatus(status) ? 2000 : false
    },
  })
}
