import { lazy, Suspense, useState } from 'react'
import type { ReactNode } from 'react'
import { ErrorBoundary } from '../../ErrorBoundary'
import { useSessionSource } from '../pipeline/useSessionSource'
import { useMapStore } from '../stores/mapStore'
import { PanelSwitch } from './PanelSwitch'
import { ScreenLoading } from './ScreenLoading'
import type { ScreenId } from './screens'

const SplatViewerTab = lazy(() => import('../../features/splat/SplatViewerTab'))
const MapTab = lazy(() => import('../../features/map/MapTab'))
const TeslaScene = lazy(() => import('../../features/tesla/TeslaScene'))
const TeslaRoute = lazy(() => import('../../features/tesla/TeslaRoute'))

/* Each panel fails on its own: a crash in the map must not take the scene down. */
function ViewPanel({ hidden, children }: { hidden: boolean; children: ReactNode }) {
  return (
    <div className="fm-view-panel" hidden={hidden}>
      <ErrorBoundary inline>
        <Suspense fallback={<ScreenLoading />}>{children}</Suspense>
      </ErrorBoundary>
    </div>
  )
}

/** Scene, Map, both together, or a Tesla's Route. A panel stays mounted once shown. */
export default function ViewSection({ screen, onImport }: { screen: ScreenId; onImport: () => void }) {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const source = useSessionSource()
  const scene = screen === 'splat' || screen === 'side-by-side'
  const map = screen === 'map' || screen === 'side-by-side'
  const route = screen === 'route'
  const both = scene && map
  const [kept, setKept] = useState({ sessionId, scene, map, route })
  // A hidden panel is not carried into another session: the scene would load unseen.
  const same = kept.sessionId === sessionId
  const next = {
    sessionId,
    scene: scene || (same && kept.scene),
    map: map || (same && kept.map),
    route: route || (same && kept.route),
  }
  if (!same || next.scene !== kept.scene || next.map !== kept.map || next.route !== kept.route) setKept(next)

  return (
    <div className="flex flex-col flex-1 min-w-0">
      <PanelSwitch screen={screen} source={source ?? 'drone'} />
      <div className={both ? 'fm-view fm-view-both' : 'fm-view'}>
        {next.scene && (
          <ViewPanel hidden={!scene}>
            {source === undefined
              ? <ScreenLoading />
              : source === 'tesla'
                ? <TeslaScene visible={scene} />
                : <SplatViewerTab visible={scene} followMap={both} />}
          </ViewPanel>
        )}
        {next.map && (
          <ViewPanel hidden={!map}><MapTab onImport={onImport} secondary={both} follow={both} /></ViewPanel>
        )}
        {next.route && (
          <ViewPanel hidden={!route}><TeslaRoute visible={route} /></ViewPanel>
        )}
      </div>
    </div>
  )
}
