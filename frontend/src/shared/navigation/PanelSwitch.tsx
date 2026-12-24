import { PLACES, SCREENS, screensIn, type ScreenId } from './screens'

/** The switch between the two screens one place holds; nothing where it holds one. */
export function PanelSwitch({ screen, onSelect }: { screen: ScreenId; onSelect: (screen: ScreenId) => void }) {
  const { place } = SCREENS[screen]
  const screens = screensIn(place)
  if (screens.length < 2) return null
  return (
    <div role="group" aria-label={`${PLACES[place].label} views`} className="fm-panel-switch flex flex-wrap shrink-0">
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
