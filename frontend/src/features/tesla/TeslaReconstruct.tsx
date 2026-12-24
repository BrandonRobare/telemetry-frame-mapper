import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import Button from '../../shared/components/Button'
import { useMapStore } from '../../shared/stores/mapStore'
import type { components } from '../../types/api.generated'
import { driveName, useTeslaCapture, useTeslaDrives, useTeslaTiming, type TeslaDrive } from './useTeslaCapture'
import WindowAnswer from './WindowAnswer'

const muted = { color: 'var(--text-muted)' }
const card = { background: 'var(--surface)', border: '1px solid var(--border)' }

function SavedWindow({ sessionId, drive }: { sessionId: number; drive: TeslaDrive }) {
  const { data, error } = useTeslaTiming(sessionId, drive)
  return (
    <div style={{ marginTop: 8 }}>
      <p style={{ ...muted, margin: 0 }}>{driveName(drive)}</p>
      {error && <p role="alert" style={{ color: 'var(--danger)' }}>{error.message}</p>}
      {data?.window && <WindowAnswer window={data.window} />}
    </div>
  )
}

function Windows({ sessionId }: { sessionId: number }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const capture = useTeslaCapture(sessionId)
  const found = capture.data?.pages[0]
  const drives = useTeslaDrives(sessionId, found?.manifest_state === 'ready' ? found.digest : null)
  const saved = drives.data?.drives.filter((d) => d.window_saved) ?? []
  const error = capture.error ?? drives.error
  const loading = !found || (found.manifest_state === 'ready' && !drives.data)
  return (
    <section aria-labelledby="tesla-window" className="p-4" style={card}>
      <h2 id="tesla-window" className="text-base font-semibold" style={{ margin: 0 }}>This window can be used</h2>
      {error ? (
        <p role="alert" style={{ color: 'var(--danger)' }}>{error.message}</p>
      ) : loading ? (
        <p style={muted}>Loading…</p>
      ) : saved.length === 0 ? (
        <p>No window is saved yet. Measure a drive and choose a window under Clips.</p>
      ) : (
        saved.map((drive) => <SavedWindow key={drive.digest} sessionId={sessionId} drive={drive} />)
      )}
      <Button variant="ghost" size="sm" onClick={() => setRequestedTab('review')} style={{ marginTop: 8 }}>
        Open Clips
      </Button>
    </section>
  )
}

function Computer({ sessionId }: { sessionId: number }) {
  // Asking can hash several GB: once on opening, then only on request.
  const { data, error, isFetching, refetch } = useQuery({
    queryKey: ['tesla-runner', sessionId],
    queryFn: () => get<components['schemas']['TeslaRunnerOut']>(`/sessions/${sessionId}/tesla/runner`),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  return (
    <section aria-labelledby="tesla-computer" className="p-4" style={card}>
      <h2 id="tesla-computer" className="text-base font-semibold" style={{ margin: 0 }}>This computer is ready</h2>
      <div role="status">
        {isFetching ? (
          <p style={muted}>Checking…</p>
        ) : error ? (
          <p style={{ color: 'var(--danger)' }}>{error.message}</p>
        ) : data?.usable ? (
          <p style={{ color: 'var(--success)' }}>Yes. Nothing was found that stops the installed runner.</p>
        ) : (
          <>
            <p style={{ color: 'var(--warning)' }}>No.</p>
            <ul style={{ margin: '0 0 8px', paddingLeft: 18 }}>
              {data?.blockers.map((blocker) => (
                <li key={blocker.code} style={{ overflowWrap: 'anywhere', marginBottom: 6 }}>
                  <div>{blocker.message}</div>
                  <div style={muted}>{blocker.remedy}</div>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      <Button variant="ghost" size="sm" disabled={isFetching} onClick={() => void refetch()}>Check again</Button>
    </section>
  )
}

/** A Tesla session's Reconstruct: what is known about a window and this computer. No start. */
export default function TeslaReconstruct() {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  if (sessionId === null) return null
  return (
    <div className="flex-1 overflow-y-auto p-4 text-sm" style={{ color: 'var(--text)' }}>
      <div className="mx-auto flex flex-col gap-4" style={{ maxWidth: 720 }}>
        <p style={{ margin: 0 }}>The app cannot run a Tesla reconstruction yet.</p>
        <Windows sessionId={sessionId} />
        <Computer sessionId={sessionId} />
      </div>
    </div>
  )
}
