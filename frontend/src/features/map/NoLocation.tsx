import Button from '../../shared/components/Button'
import EmptyState from '../../shared/components/EmptyState'
import { usePipelineStatus } from '../../shared/pipeline/usePipelineStatus'
import { useMapStore } from '../../shared/stores/mapStore'

/** In place of a map that would be empty because no photo has a position. */
export default function NoLocation({ sessionId, photos }: { sessionId: number; photos: number }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const { result } = usePipelineStatus(sessionId)
  return (
    <EmptyState
      heading="h2"
      title={photos === 0 ? 'This session has no photos' : 'No photo in this session has a location'}
      description="The map needs GPS positions. A flight log can add them in GPS Sync, and the frames can be reviewed without them."
    >
      <Button variant="ghost" onClick={() => setRequestedTab('gps-sync')}>Open GPS Sync</Button>
      <Button variant="ghost" onClick={() => setRequestedTab('review')}>Open Frames</Button>
      {result === 'scene' && <Button variant="ghost" onClick={() => setRequestedTab('splat')}>Open 3D</Button>}
    </EmptyState>
  )
}
