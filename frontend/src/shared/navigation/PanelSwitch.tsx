import type { CaptureSource } from '../pipeline/stages'
import { useMapStore } from '../stores/mapStore'
import { SCREENS, screensIn, type ScreenId } from './screens'

/** View's switch between the scene, the map or route, and both. */
export function PanelSwitch({ screen, source }: { screen: ScreenId; source: CaptureSource }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  return (
    <div role="group" aria-label="View views" className="fm-panel-switch flex flex-wrap shrink-0">
      {screensIn('view', source).map((id) => (
        <button
          key={id}
          type="button"
          className="fm-panel-item"
          aria-current={id === screen ? 'true' : undefined}
          onClick={() => setRequestedTab(id)}
        >
          {SCREENS[id].label}
        </button>
      ))}
    </div>
  )
}
