import type { components } from '../../types/api.generated'
import type { MeasurePoint } from './types'

export type SavedMeasurement = components['schemas']['MeasurementOut']

export type MeasureMode = 'measure-dist' | 'measure-area' | 'measure-profile' | 'measure-volume'

export interface DrawnMeasurement {
  kind: 'distance' | 'area'
  /** Metres or square metres, both measured level. */
  value: number
  unit: 'm' | 'm²'
}

/** "2.2 m", "1.25 km", "333 m²", "1.80 ha". */
export function formatMeasure(value: number, unit: string): string {
  if (unit === 'm' && value >= 1000) return `${(value / 1000).toFixed(2)} km`
  if (unit === 'm²' && value >= 10_000) return `${(value / 10_000).toFixed(2)} ha`
  return `${value.toFixed(unit === 'm²' && value >= 100 ? 0 : 1)} ${unit}`
}

/** What a drawing measures. Null for a tool with no saved kind, or without positions. */
export async function measureDrawing(
  points: MeasurePoint[], mode: MeasureMode | null,
): Promise<DrawnMeasurement | null> {
  if (!points.every((point) => point.gps)) return null
  const coords = points.map((p): [number, number] => [p.gps!.lon, p.gps!.lat])
  const [first] = coords
  if (mode === 'measure-dist' && coords.length >= 2) {
    const { default: distance } = await import('@turf/distance')
    return { kind: 'distance', unit: 'm', value: distance(first!, coords.at(-1)!, { units: 'meters' }) }
  }
  if (mode === 'measure-area' && coords.length >= 3) {
    const { default: area } = await import('@turf/area')
    const ring = [...coords, first!]
    return { kind: 'area', unit: 'm²', value: area({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [ring] }, properties: {} }) }
  }
  return null
}
