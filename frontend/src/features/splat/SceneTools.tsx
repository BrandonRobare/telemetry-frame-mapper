import { Button } from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import type { IconName } from '../../shared/components/Icon'
import HowToMove from './HowToMove'
import { TOOLS } from './tools'
import type { Tool } from './tools'
import type { ActiveTool } from './types'

/** Everything that can be done to the scene with a press on it, by name. */
export default function SceneTools({ active, onChoose, measuring, surfaceReason, drawn, onClear, onReset }: {
  active: ActiveTool
  onChoose: (tool: ActiveTool) => void
  /** The scene has a scale and a location. SceneNotice says so when it has none. */
  measuring: boolean
  /** Why profile and volume are off, or null. */
  surfaceReason: string | null
  /** There is something for Clear to clear. */
  drawn: boolean
  onClear: () => void
  onReset: () => void
}) {
  const tool = (id: ActiveTool, icon: IconName, name: string, off = false) => (
    <Button key={id} variant="quiet" aria-pressed={active === id} disabled={off} onClick={() => onChoose(active === id ? 'none' : id)}>
      <Icon name={icon} />
      {name}
    </Button>
  )
  return (
    <div className="fm-rows">
      {tool('none', 'globe', 'Look around')}
      {(Object.keys(TOOLS) as Tool[]).map((id) => tool(
        id, TOOLS[id].icon, TOOLS[id].name,
        !measuring || (surfaceReason !== null && (id === 'measure-profile' || id === 'measure-volume')),
      ))}
      <Button variant="quiet" disabled={!drawn} onClick={onClear}><Icon name="bin" />Clear</Button>
      {measuring && surfaceReason && <p>{surfaceReason}</p>}
      <hr />
      <Button variant="quiet" onClick={onReset}><Icon name="undo" />Reset view</Button>
      <HowToMove />
    </div>
  )
}
