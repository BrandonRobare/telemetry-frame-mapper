import { useCallback, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { Map as LeafletMap } from 'leaflet'
import { Button } from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import { OpenButton, Over, OverPanel } from '../../shared/components/Over'
import { useOver } from '../../shared/components/useOver'
import { useMapStore } from '../../shared/stores/mapStore'
import { countOf } from '../../shared/utils/count'
import { basemapOf, BASEMAPS } from './basemaps'

interface Props {
  photoCount: number
  /** What is going on with the photos. */
  notice: ReactNode
  /** What belongs to a layer, shown while it is on. */
  footprints: ReactNode
  coverage: ReactNode
  slope: ReactNode
  card: ReactNode
  map: LeafletMap | null
}

/** Everything that lies on the map. */
export default function MapPanels(props: Props) {
  return <Over><Panels {...props} /></Over>
}

function Panels({ photoCount, notice, card, map, ...details }: Props) {
  const { narrow, open, close } = useOver()
  const activeLayers = useMapStore((s) => s.activeLayers)
  const toggleLayer = useMapStore((s) => s.toggleLayer)
  const basemapId = useMapStore((s) => s.basemapId)
  const setBasemapId = useMapStore((s) => s.setBasemapId)

  const layer = (key: keyof typeof activeLayers, label: string) => (
    <Button variant="quiet" aria-pressed={activeLayers[key]} onClick={() => toggleLayer(key)}>{label}</Button>
  )
  const layers = (
    <>
      {/* None are counted while they come in: until then the map has only their outlines. */}
      {layer('photos', photoCount ? countOf(photoCount, 'photo') : 'Photos')}
      {layer('footprints', 'Footprints')}
      {layer('coverage', 'Coverage')}
      {layer('slope', 'Slope')}
    </>
  )
  const shown = (['footprints', 'slope', 'coverage'] as const).map((key) => (
    activeLayers[key] && details[key] && <div key={key} className="fm-panel fm-map-layer">{details[key]}</div>
  ))
  const basemap = (
    <select aria-label="Basemap" value={basemapId} onChange={(event) => setBasemapId(event.target.value)}>
      {Object.entries(BASEMAPS).map(([id, { label }]) => <option key={id} value={id}>{label}</option>)}
    </select>
  )
  const offline = basemapId === 'offline_mbtiles' && (
    <p>Offline mode expects local tiles at /tiles/{'{z}'}/{'{x}'}/{'{y}'}.png.</p>
  )

  return (
    <>
      <div className="fm-over-side">
        {notice && <div role="status" className="fm-panel fm-over-notice">{notice}</div>}
        {narrow && <OpenButton name="layers" at="top"><Icon name="layers" />Layers</OpenButton>}
        {narrow && open === 'layers' && (
          <OverPanel title="Layers" onClose={close}>
            <div role="group" aria-label="Show" className="fm-line">{layers}</div>
            {shown}
            <div className="fm-map-layer">
              <label>Basemap {basemap}</label>
              {offline}
            </div>
          </OverPanel>
        )}
        {!narrow && (
          <div className="fm-over-foot">
            <div role="group" aria-label="Show" className="fm-panel fm-line">
              <span className="fm-line-name"><Icon name="layers" />Show</span>
              {layers}
            </div>
            {shown}
          </div>
        )}
      </div>
      <div className="fm-over-side">
        {/* One at a time where there is little room. */}
        {!(narrow && open) && card}
        <div className="fm-over-foot">
          <div className="fm-panel fm-line fm-map-bar">
            <small>{basemapOf(basemapId).attribution}</small>
            {!narrow && basemap}
            <Zoom map={map} />
          </div>
          {!narrow && offline && <div className="fm-panel fm-map-layer">{offline}</div>}
        </div>
      </div>
    </>
  )
}

function Zoom({ map }: { map: LeafletMap | null }) {
  const watch = useCallback((changed: () => void) => {
    map?.on('zoomend zoomlevelschange', changed)
    return () => { map?.off('zoomend zoomlevelschange', changed) }
  }, [map])
  const zoom = useSyncExternalStore(watch, () => map?.getZoom())
  // aria-disabled, so that the button keeps the focus at the last step.
  return (
    <>
      <Button
        variant="quiet" className="fm-square" aria-label="Zoom out"
        aria-disabled={!map || zoom === map.getMinZoom()} onClick={() => map?.zoomOut()}
      >
        <Icon name="minus" />
      </Button>
      <Button
        variant="quiet" className="fm-square" aria-label="Zoom in"
        aria-disabled={!map || zoom === map.getMaxZoom()} onClick={() => map?.zoomIn()}
      >
        <Icon name="plus" />
      </Button>
    </>
  )
}
