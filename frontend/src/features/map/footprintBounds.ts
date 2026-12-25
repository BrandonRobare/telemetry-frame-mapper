import { geoJSON, latLngBounds, type LatLngBounds } from 'leaflet'
import { parseRenderableGeoJSON } from '../../shared/utils/geojson'
import type { Footprint } from '../../types/api'

/** The box around every footprint that can be drawn; not valid when none can. */
export function footprintBounds(footprints: Footprint[]): LatLngBounds {
  const bounds = latLngBounds([])
  for (const footprint of footprints) {
    const geometry = parseRenderableGeoJSON(footprint.geom_geojson)
    if (geometry) bounds.extend(geoJSON(geometry as GeoJSON.GeoJsonObject).getBounds())
  }
  return bounds
}
