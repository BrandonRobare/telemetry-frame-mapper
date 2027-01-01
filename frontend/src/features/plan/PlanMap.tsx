import { useEffect, useState } from 'react'
import { MapContainer, TileLayer, GeoJSON, useMap } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import 'leaflet-draw/dist/leaflet.draw.css'
import 'leaflet-draw'
import { FAILED_MARK, MARK, PLAIN_MARK } from '../../shared/marks'

interface DrawControlProps {
  onPolygonDrawn: (geojsonStr: string) => void
}

function DrawControl({ onPolygonDrawn }: DrawControlProps) {
  const map = useMap()

  useEffect(() => {
    const drawnItems = new L.FeatureGroup()
    map.addLayer(drawnItems)

    // L.Control.Draw is augmented by @types/leaflet-draw
    const drawControl = new (L.Control as unknown as { Draw: new (opts: unknown) => L.Control }).Draw({
      edit: { featureGroup: drawnItems },
      draw: {
        polygon: { shapeOptions: { color: MARK, fillOpacity: 0.1 } },
        polyline: false,
        rectangle: false,
        circle: false,
        marker: false,
        circlemarker: false,
      },
    })
    map.addControl(drawControl)

    const handler = (e: L.LeafletEvent) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const layer = (e as any).layer as L.Layer
      drawnItems.clearLayers()
      drawnItems.addLayer(layer)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const geom = (layer as any).toGeoJSON().geometry
      onPolygonDrawn(JSON.stringify(geom))
    }

    map.on('draw:created', handler)

    return () => {
      map.off('draw:created', handler)
      map.removeControl(drawControl)
      map.removeLayer(drawnItems)
    }
  }, [map, onPolygonDrawn])

  return null
}

/** Goes to where the lanes are. */
function FitLanes({ lanes }: { lanes: object }) {
  const map = useMap()
  useEffect(() => {
    const bounds = L.geoJSON(lanes as GeoJSON.GeoJsonObject).getBounds()
    if (bounds.isValid()) map.fitBounds(bounds, { padding: [48, 48], animate: false })
  }, [map, lanes])
  return null
}

interface PlanMapProps {
  lanesGeoJSON: object | null
  /** Go to the lanes: their area was not drawn on this map, so it can be somewhere else. */
  fit: boolean
  onPolygonDrawn: (geojsonStr: string) => void
}

export default function PlanMap({ lanesGeoJSON, fit, onPolygonDrawn }: PlanMapProps) {
  // Keep the first callback so DrawControl doesn't re-mount on parent re-renders
  const [stableCallback] = useState(() => onPolygonDrawn)

  return (
    <MapContainer
      center={[39.5, -98.35]}
      zoom={4}
      style={{ height: '100%', width: '100%' }}
    >
      <TileLayer
        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        attribution="© OpenStreetMap contributors"
      />

      <DrawControl onPolygonDrawn={stableCallback} />

      {lanesGeoJSON && (
        <GeoJSON
          key={JSON.stringify(lanesGeoJSON)}
          data={lanesGeoJSON as GeoJSON.GeoJsonObject}
          style={feature => feature?.properties?.outside
            ? { color: FAILED_MARK, weight: 4, dashArray: '8 5' }
            : { color: PLAIN_MARK, weight: 2, fillOpacity: 0 }}
        />
      )}
      {lanesGeoJSON && fit && <FitLanes lanes={lanesGeoJSON} />}
    </MapContainer>
  )
}
