import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import type { Job } from '../../types/api'

/**
 * Whether to hold the scene of *runId* back because a run on this computer is training,
 * on the same GPU. A scene that is already open is left alone. A run on a remote worker
 * has its own status, so it does not count.
 */
export function useTrainingHold(runId: number | null) {
  const [opened, setOpened] = useState<number | null>(null)
  const training = useQuery({
    queryKey: ['jobs', 'training'],
    queryFn: () => get<Job[]>('/jobs/?status=running_gsplat&limit=1'),
    enabled: runId !== null,
    refetchInterval: 5000,
    retry: false,
  })
  const busy = Array.isArray(training.data) && training.data.length > 0
  const held = runId !== null && opened !== runId && (training.isPending || busy)
  if (runId !== null) {
    if (!held && opened !== runId) setOpened(runId)
    else if (held && opened !== null) setOpened(null)
  }
  return { held, checking: held && training.isPending, open: () => setOpened(runId) }
}
