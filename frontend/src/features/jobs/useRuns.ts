// The runs of flights and the scene builds of drives as one list.
import { useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import { isLiveReconstructionStatus, useReconstructionStatusEvents } from '../../shared/api/reconstructionStatusEvents'
import { isLiveJobStatus } from '../../shared/jobs/status'
import type { Job } from '../../types/api'
import { useTeslaBuilds, type TeslaBuild } from '../tesla/useTeslaScenes'

/** The most that `/jobs/` gives at once. */
const PAGE = 200

export interface Entry {
  /** "run-4" or "build-8": the builds of drives have numbers of their own. */
  key: string
  sessionId: number
  status: string
  live: boolean
  started: string | null
  ended: string | null
  error: string | null
  run?: Job
  build?: TeslaBuild
}

export const ofRun = (run: Job): Entry => ({
  key: `run-${run.id}`, sessionId: run.session_id, status: run.status, live: isLiveReconstructionStatus(run.status),
  started: run.started_at, ended: run.completed_at, error: run.error_msg, run,
})

export const ofBuild = (build: TeslaBuild): Entry => ({
  key: `build-${build.id}`, sessionId: build.target_id, status: build.status === 'completed' ? 'complete' : build.status,
  live: isLiveJobStatus(build.status), started: build.started_at, ended: build.completed_at, error: build.error_msg, build,
})

// What is being worked on, then what waits, then the rest with the newest first.
const rank = (entry: Entry) => (!entry.live ? 2 : entry.started ? 0 : 1)
// One that was cancelled while it waited never started.
const when = (entry: Entry) => Date.parse(entry.started ?? entry.ended ?? '') || 0

export function useRuns() {
  const [pages, setPages] = useState(1)
  const [connected, setConnected] = useState<ReadonlySet<number>>(new Set())
  const results = useQueries({
    queries: Array.from({ length: pages }, (_, page) => ({
      // Under `jobs` as a plain list: the live status of a run is written into every such list.
      queryKey: ['jobs', page * PAGE, PAGE],
      queryFn: () => get<Job[]>(`/jobs/?skip=${page * PAGE}&limit=${PAGE}`),
      refetchInterval: ({ state }: { state: { data?: Job[] } }) =>
        state.data?.some((run) => isLiveReconstructionStatus(run.status) && !connected.has(run.id)) ? 3000 : 30_000,
    })),
  })
  const builds = useTeslaBuilds()
  // A new run moves the others on, and one can then be on two pages for a moment.
  const runs = [...new Map(results.flatMap((page) => page.data ?? []).map((run) => [run.id, run])).values()]
  useReconstructionStatusEvents(runs, setConnected)

  const last = results.at(-1)!
  return {
    entries: [...runs.map(ofRun), ...(builds.data ?? []).map(ofBuild)].sort((a, b) => rank(a) - rank(b) || when(b) - when(a)),
    loading: results[0]!.isLoading || builds.isLoading,
    failed: builds.isLoadingError || results.some((page) => page.isLoadingError),
    /** Gets the next page. null: this is all. */
    showOlder: last.isLoading || last.data?.length === PAGE ? () => setPages(pages + 1) : null,
    loadingOlder: pages > 1 && last.isLoading,
  }
}
