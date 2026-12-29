import { geoJSON, latLngBounds, type LatLngBounds } from 'leaflet'
import { parseRenderableGeoJSON } from '../../shared/utils/geojson'
import type { Footprint } from '../../types/api'

export interface MapPoint { id: number; latitude: number; longitude: number }

/** The box around every footprint and point that can be drawn; not valid when none can. */
export function footprintBounds(footprints: Footprint[], points: MapPoint[] = []): LatLngBounds {
  const bounds = latLngBounds(points.map((point) => [point.latitude, point.longitude]))
  for (const footprint of footprints) {
    const geometry = parseRenderableGeoJSON(footprint.geom_geojson)
    if (geometry) bounds.extend(geoJSON(geometry as GeoJSON.GeoJsonObject).getBounds())
  }
  return bounds
}
