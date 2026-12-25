import Button from '../../shared/components/Button'
import { useMapStore } from '../../shared/stores/mapStore'
import SceneBuild from './SceneBuild'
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
      {data?.window && <SceneBuild sessionId={sessionId} timing={data} />}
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
      <h2 id="tesla-window" className="text-base font-semibold" style={{ margin: 0 }}>Saved window</h2>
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

/** A Tesla session's Reconstruct: the saved windows and the scenes built from them. */
export default function TeslaReconstruct() {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  if (sessionId === null) return null
  return (
    <div className="flex-1 overflow-y-auto p-4 text-sm" style={{ color: 'var(--text)' }}>
      <div className="mx-auto flex flex-col gap-4" style={{ maxWidth: 720 }}>
        <Windows sessionId={sessionId} />
      </div>
    </div>
  )
}
