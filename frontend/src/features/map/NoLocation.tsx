import Button from '../../shared/components/Button'
import { usePipelineStatus } from '../../shared/pipeline/usePipelineStatus'
import { useMapStore } from '../../shared/stores/mapStore'

/** In place of a map that would be empty because no photo has a position. */
export default function NoLocation({ sessionId, photos }: { sessionId: number; photos: number }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const { result } = usePipelineStatus(sessionId)
  return (
    <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
      <h2 className="font-semibold" style={{ fontSize: 'var(--text-sm)', color: 'var(--text)', margin: 0 }}>
        {photos === 0 ? 'This session has no photos' : 'No photo in this session has a location'}
      </h2>
      <p style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', maxWidth: 380, margin: 0 }}>
        The map needs GPS positions. A flight log can add them in GPS Sync, and the frames can be
        reviewed without them.
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button onClick={() => setRequestedTab('gps-sync')}>Open GPS Sync</Button>
        <Button variant="ghost" onClick={() => setRequestedTab('review')}>Open Frames</Button>
        {result === 'scene' && <Button variant="ghost" onClick={() => setRequestedTab('splat')}>Open 3D</Button>}
      </div>
    </div>
  )
}
