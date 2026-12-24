import type { CaptureSource } from '../pipeline/stages'
import { SCREENS, placeLabel, screensIn, type ScreenId } from './screens'

/** The switch between the two screens one place holds; nothing where it holds one. */
interface Props {
  screen: ScreenId
  source: CaptureSource
  onSelect: (screen: ScreenId) => void
}

export function PanelSwitch({ screen, source, onSelect }: Props) {
  const { place } = SCREENS[screen]
  const screens = screensIn(place, source)
  if (screens.length < 2) return null
  return (
    <div role="group" aria-label={`${placeLabel(place, source)} views`} className="fm-panel-switch flex flex-wrap shrink-0">
      {screens.map((id) => (
        <button
          key={id}
          type="button"
          className="fm-panel-item"
          aria-current={id === screen ? 'true' : undefined}
          onClick={() => onSelect(id)}
        >
          {SCREENS[id].label}
        </button>
      ))}
    </div>
  )
}
