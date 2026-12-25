import type { Footprint } from '../../types/api'

export function comparisonFootprintGeoJson(footprints: Footprint[]) {
  return {
    type: 'FeatureCollection' as const,
    features: footprints.reduce<{ type: 'Feature'; geometry: unknown; properties: { id: number } }[]>(
      (features, footprint) => {
        try {
          features.push({
            type: 'Feature',
            geometry: JSON.parse(footprint.geom_geojson ?? 'null'),
            properties: { id: footprint.id },
          })
        } catch {
          // A malformed footprint must not hide the rest of this session's map context.
        }
        return features
      },
      [],
    ),
  }
}
