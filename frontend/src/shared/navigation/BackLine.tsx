import type { ReactNode } from 'react'
import Button from '../components/Button'
import { Icon } from '../components/Icon'
import { useMapStore } from '../stores/mapStore'
import { SCREENS, type ScreenId } from './screens'

/** The first line of a second screen: the way back, its name, and what it can do. */
export function BackLine({ to, title, children }: { to: ScreenId; title: string; children?: ReactNode }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  return (
    <div className="fm-back">
      <Button variant="quiet" onClick={() => setRequestedTab(to)}>
        <Icon name="left" />
        {SCREENS[to].label}
      </Button>
      <h1>{title}</h1>
      {children}
    </div>
  )
}

export default BackLine
