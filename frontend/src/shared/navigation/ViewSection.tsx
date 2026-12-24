import { lazy, Suspense, useState } from 'react'
import type { ReactNode } from 'react'
import { ErrorBoundary } from '../../ErrorBoundary'
import { useMapStore } from '../stores/mapStore'
import { ScreenLoading } from './ScreenLoading'
import type { ScreenId } from './screens'

const SplatViewerTab = lazy(() => import('../../features/splat/SplatViewerTab'))
const MapTab = lazy(() => import('../../features/map/MapTab'))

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

/** Scene, Map and both together. A panel stays mounted once shown, so switching keeps it. */
export default function ViewSection({ screen, onImport }: { screen: ScreenId; onImport: () => void }) {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const scene = screen !== 'map'
  const map = screen !== 'splat'
  const both = scene && map
  const [kept, setKept] = useState({ sessionId, scene, map })
  // A hidden panel is not carried into another session: the scene would load unseen.
  const same = kept.sessionId === sessionId
  const next = { sessionId, scene: scene || (same && kept.scene), map: map || (same && kept.map) }
  if (!same || next.scene !== kept.scene || next.map !== kept.map) setKept(next)

  return (
    <div className={both ? 'fm-view fm-view-both' : 'fm-view'}>
      {next.scene && (
        <ViewPanel hidden={!scene}><SplatViewerTab visible={scene} followMap={both} /></ViewPanel>
      )}
      {next.map && (
        <ViewPanel hidden={!map}><MapTab onImport={onImport} secondary={both} follow={both} /></ViewPanel>
      )}
    </div>
  )
}
