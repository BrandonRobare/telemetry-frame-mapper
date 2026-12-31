import type { IconName } from '../../shared/components/Icon'
import type { ActiveTool } from './types'

export type Tool = Exclude<ActiveTool, 'none'>

/** The tools that place points. `needs`: the fewest points a drawing can be finished with. */
export const TOOLS: Record<Tool, { icon: IconName; name: string; start: string; needs: number; point: string }> = {
  annotate: { icon: 'pin', name: 'Annotate', start: 'Press the scene where the note belongs.', needs: 1, point: 'point' },
  'measure-dist': { icon: 'ruler', name: 'Distance', start: 'Press the scene at both ends.', needs: 2, point: 'point' },
  'measure-area': { icon: 'area', name: 'Area', start: 'Press the scene at each corner.', needs: 3, point: 'corner' },
  'measure-profile': { icon: 'profile', name: 'Profile', start: 'Press the scene along the line.', needs: 2, point: 'point' },
  'measure-volume': { icon: 'volume', name: 'Volume', start: 'Press the scene at each corner.', needs: 3, point: 'corner' },
}
