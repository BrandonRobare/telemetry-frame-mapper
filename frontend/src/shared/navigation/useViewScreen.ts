import { useHasLocatedPhoto } from '../../features/map/hooks/useLocatedPhotos'
import type { PipelineStatus } from '../pipeline/usePipelineStatus'
import { screensIn, type Place, type ScreenId } from './screens'

/** The screen a session section opens on. View opens on 3D where the map would be empty. */
export function useViewScreen(sessionId: number | null, { result, source }: PipelineStatus) {
  const hasMap = screensIn('view', source).includes('map')
  const located = useHasLocatedPhoto(result === 'scene' && hasMap ? sessionId : null)
  return (place: Place): ScreenId =>
    place === 'view' && result === 'scene' && located === false ? 'splat' : screensIn(place, source)[0]!
}
