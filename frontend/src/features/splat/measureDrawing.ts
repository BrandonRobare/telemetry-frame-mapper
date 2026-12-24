import type { MeasurePoint } from './types'

export type MeasureMode = 'measure-dist' | 'measure-area' | 'measure-profile' | 'measure-volume'

export interface DrawnMeasurement {
  kind: 'distance' | 'area'
  /** Metres or square metres, both measured level. */
  value: number
  unit: 'm' | 'm²'
}

/** What a finished drawing measures. Null for a tool with no saved kind, or without positions. */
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
