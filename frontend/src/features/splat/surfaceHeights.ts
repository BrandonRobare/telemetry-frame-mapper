import { post } from '../../shared/api/client'
import type { GeoTransform, SurfaceHeights, SurfacePoint } from '../../types/api'
import {
  MIN_SURFACE_COVERAGE,
  boundaryReferenceElevation,
  computeVolume,
  sampleProfile,
} from './measurementMath'
import type { ProfileSample, SurfaceSampler, VolumeResult, WorldPoint3 } from './measurementMath'
import { sceneToMetres } from './useViewerCoords'
import type { SceneRay } from './useViewerCoords'

// Heights come from the server while the measurement maths reads them synchronously,
// so each measurement runs twice: once to collect the points it needs, once with the
// heights fetched for exactly those points.

const MIN_SPACING_M = 0.1
const PROFILE_STEPS = 1_000
const OUTLINE_STEPS = 2_000
const GRID_CELLS = 10_000

export function fetchSurfaceHeights(
  reconstructionId: number,
  points: readonly WorldPoint3[],
): Promise<SurfaceHeights> {
  return post<SurfaceHeights>(`/reconstruction/${reconstructionId}/surface-heights`, {
    points: points.map((p) => [p.x, p.y, p.z]),
  })
}

/** Where a line of sight first meets the surface. Rejects, with a message for the user, if nowhere. */
export async function pickSurfacePoint(
  reconstructionId: number,
  { origin, direction }: SceneRay,
): Promise<WorldPoint3> {
  const { point } = await post<SurfacePoint>(`/reconstruction/${reconstructionId}/surface-point`, {
    origin: [origin.x, origin.y, origin.z],
    direction: [direction.x, direction.y, direction.z],
  })
  if (!point) throw new Error('No point placed: there is no reconstructed surface under that click.')
  const [x, y, z] = point
  return { x, y, z }
}

const pointKey = (p: WorldPoint3) => `${p.x},${p.y},${p.z}`

/** Reads heights that were fetched beforehand; asking for any other point is a bug. */
export function prefetchedSampler(
  points: readonly WorldPoint3[],
  heights: readonly (number | null)[],
): SurfaceSampler {
  if (heights.length !== points.length) {
    throw new Error('The server returned the wrong number of surface heights')
  }
  const byPoint = new Map(points.map((p, i) => [pointKey(p), heights[i]]))
  return (p) => {
    const height = byPoint.get(pointKey(p))
    if (height === undefined) throw new Error('Surface height was not fetched for this point')
    return height
  }
}

async function measure<T>(
  reconstructionId: number,
  compute: (sampler: SurfaceSampler) => T,
): Promise<T> {
  const wanted = new Map<string, WorldPoint3>()
  compute((p) => {
    wanted.set(pointKey(p), p)
    return null
  })
  const points = [...wanted.values()]
  const { heights_m } = await fetchSurfaceHeights(reconstructionId, points)
  return compute(prefetchedSampler(points, heights_m))
}

function lengthM(line: readonly WorldPoint3[], geo: GeoTransform): number {
  const m = line.map((p) => sceneToMetres(p, geo))
  return m.slice(1).reduce(
    (sum, p, i) => sum + Math.hypot(p.east - m[i]!.east, p.north - m[i]!.north), 0,
  )
}

function areaM2(polygon: readonly WorldPoint3[], geo: GeoTransform): number {
  const m = polygon.map((p) => sceneToMetres(p, geo))
  const doubled = m.reduce((sum, a, i) => {
    const b = m[(i + 1) % m.length]!
    return sum + a.east * b.north - b.east * a.north
  }, 0)
  return Math.abs(doubled) / 2
}

export function measureProfile(
  reconstructionId: number,
  line: readonly WorldPoint3[],
  geo: GeoTransform,
): Promise<ProfileSample[]> {
  const spacing = Math.max(MIN_SPACING_M, lengthM(line, geo) / PROFILE_STEPS)
  return measure(reconstructionId, (sampler) => sampleProfile(line, sampler, geo, spacing))
}

/** Rejects, with a message for the user, when missing surface data would skew the result. */
export async function measureVolume(
  reconstructionId: number,
  polygon: readonly WorldPoint3[],
  geo: GeoTransform,
): Promise<VolumeResult> {
  const area = areaM2(polygon, geo)
  if (polygon.length < 3 || area < MIN_SPACING_M ** 2) {
    throw new Error('Draw an outline with at least three separate corners.')
  }
  const spacing = Math.max(MIN_SPACING_M, Math.sqrt(area / GRID_CELLS))
  const outlineSpacing = Math.max(
    spacing, lengthM([...polygon, ...polygon.slice(0, 1)], geo) / OUTLINE_STEPS,
  )
  const { base, volume } = await measure(reconstructionId, (sampler) => {
    const base = boundaryReferenceElevation(polygon, sampler, geo, outlineSpacing)
    return { base, volume: computeVolume(polygon, sampler, base ?? 0, geo, spacing) }
  })
  if (base === null) {
    throw new Error('No volume: too much of the outline has no surface data to set the base height.')
  }
  if (volume.cellCount === 0) throw new Error('The outline is too small to measure.')
  const covered = volume.sampleCount / volume.cellCount
  if (covered < MIN_SURFACE_COVERAGE) {
    throw new Error(
      `No volume: only ${Math.floor(covered * 100)}% of the outlined area has surface data ` +
      `(${MIN_SURFACE_COVERAGE * 100}% is needed).`,
    )
  }
  return volume
}
