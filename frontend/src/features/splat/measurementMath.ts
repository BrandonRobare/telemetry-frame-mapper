import type { GeoTransform } from '../../types/api'
import { metresPerSceneUnit, metresToScene, sceneToMetres, worldToGps } from './useViewerCoords'

// ---------------------------------------------------------------------------
// Shared measurement math — pure functions for profile sampling & volume.
//
// Both tools report surface heights in metres, so they need two things this
// module refuses to fake (#953):
//   * a real surface sampler — heights read from the reconstructed surface
//     (a DSM or point-cloud height query), never a constant ground plane; and
//   * a georeferenced reconstruction — scene units only become metres once
//     scaled by geo_transform.scale.
// Scene axes are tilted arbitrarily, so lengths and areas are measured after
// mapping to metres east and north; scene X and Z are not the ground plane.
// surfaceMeasurementGate() says whether both are present; sampleProfile() and
// computeVolume() throw SurfaceMeasurementUnavailableError when they are not.
// ---------------------------------------------------------------------------

export interface WorldPoint3 {
  x: number
  y: number
  z: number
}

/**
 * Surface elevation in metres above or below a scene point (its own height is
 * ignored), or null where the surface has no data. It must read the reconstructed
 * surface: a constant or ground-plane function is not a surface sampler.
 */
export type SurfaceSampler = (point: WorldPoint3) => number | null

export const NO_SURFACE_SAMPLER_REASON =
  'Profile and volume are off: this reconstruction has no trained splat to read surface ' +
  'heights from.'

export const NOT_GEOREFERENCED_REASON =
  'Profile and volume are off: this reconstruction is not georeferenced, so heights and ' +
  'distances cannot be given in metres.'

export class SurfaceMeasurementUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SurfaceMeasurementUnavailableError'
  }
}

export type SurfaceMeasurementGate =
  | { available: true; sampler: SurfaceSampler; geo: GeoTransform; metresPerUnit: number }
  | { available: false; reason: string }

/** Whether profile and volume can run, and if not, a short reason to show the user. */
export function surfaceMeasurementGate(
  sampler: SurfaceSampler | null | undefined,
  geo: GeoTransform | null | undefined,
): SurfaceMeasurementGate {
  if (typeof sampler !== 'function') return { available: false, reason: NO_SURFACE_SAMPLER_REASON }
  const metresPerUnit = metresPerSceneUnit(geo)
  if (!geo || metresPerUnit === null) return { available: false, reason: NOT_GEOREFERENCED_REASON }
  return { available: true, sampler, geo, metresPerUnit }
}

function requireSurface(
  sampler: SurfaceSampler | null | undefined,
  geo: GeoTransform | null | undefined,
) {
  const gate = surfaceMeasurementGate(sampler, geo)
  if (!gate.available) throw new SurfaceMeasurementUnavailableError(gate.reason)
  return gate
}

function requirePositive(name: string, value: number): void {
  // A zero step never advances the sampling loops below.
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a finite value greater than zero`)
  }
}

// ---------------------------------------------------------------------------
// Profile sampling
// ---------------------------------------------------------------------------

export interface ProfileSample {
  /** Cumulative horizontal distance along the polyline in metres */
  distance_m: number
  /** World X */
  x: number
  /** World Z */
  z: number
  /** Surface elevation in metres from the sampler (null where the surface has no data) */
  elevation: number | null
  /** GPS lat from the geo-transform */
  lat: number | null
  /** GPS lon */
  lon: number | null
}

export function sampleProfile(
  points: readonly WorldPoint3[],
  sampler: SurfaceSampler | null | undefined,
  geo: GeoTransform | null | undefined,
  sampleSpacingM = 0.5,
): ProfileSample[] {
  const surface = requireSurface(sampler, geo)
  requirePositive('sampleSpacingM', sampleSpacingM)
  const [first, ...rest] = points
  if (!first || rest.length === 0) return []

  const samples: ProfileSample[] = []
  let cumulativeDistanceM = 0

  let a = first
  for (const [i, b] of rest.entries()) {
    const dx = b.x - a.x
    const dy = b.y - a.y
    const dz = b.z - a.z
    const from = sceneToMetres(a, surface.geo)
    const to = sceneToMetres(b, surface.geo)
    const segLenM = Math.hypot(to.east - from.east, to.north - from.north)
    const steps = Math.max(1, Math.round(segLenM / sampleSpacingM))

    for (let s = i === 0 ? 0 : 1; s <= steps; s++) {
      const t = s / steps
      const point = { x: a.x + dx * t, y: a.y + dy * t, z: a.z + dz * t }
      const gps = worldToGps(point, surface.geo)

      samples.push({
        distance_m: cumulativeDistanceM + segLenM * t,
        x: point.x,
        z: point.z,
        elevation: surface.sampler(point),
        lat: gps?.lat ?? null,
        lon: gps?.lon ?? null,
      })
    }

    cumulativeDistanceM += segLenM
    a = b
  }

  return samples
}

// ---------------------------------------------------------------------------
// Volume (cut/fill) calculation
// ---------------------------------------------------------------------------

export interface VolumeResult {
  /** Volume above reference (cut) in m³ */
  cut_m3: number
  /** Volume below reference (fill) in m³ */
  fill_m3: number
  /** Net volume (cut - fill) in m³ */
  net_m3: number
  /** Cut in yd³ */
  cut_yd3: number
  /** Fill in yd³ */
  fill_yd3: number
  /** Net in yd³ */
  net_yd3: number
  /** Number of grid cells with valid surface samples */
  sampleCount: number
  /** Number of grid cells inside the polygon, with or without a surface sample */
  cellCount: number
  /** Grid spacing used (m) */
  gridSpacingM: number
  /** Base elevation the cut and fill are measured from (m) */
  referenceElevationM: number
}

const M3_TO_YD3 = 1.3079506193

/**
 * Compute cut/fill volume by sampling a grid within the polygon.
 *
 * The polygon is defined by its vertices, seen from straight above. Each grid cell is
 * tested for polygon containment; if contained, the sampler is queried at the
 * cell center.  Height difference = surface elevation − referenceElevationM.
 * Positive → cut (above reference), negative → fill (below reference).
 * Cells without a surface height add nothing; compare sampleCount with cellCount.
 *
 * @param polygon    polygon vertices in scene coordinates
 * @param sampler    real surface sampler: scene point → elevation (m) or null
 * @param referenceElevationM  flat base elevation (m); extension point for
 *                            second surface via a different sampler
 * @param geo        geo-transform; its scale converts scene units to metres
 * @param gridSpacingM  grid cell size in metres (default 0.5)
 */
export function computeVolume(
  polygon: readonly WorldPoint3[],
  sampler: SurfaceSampler | null | undefined,
  referenceElevationM: number,
  geo: GeoTransform | null | undefined,
  gridSpacingM = 0.5,
): VolumeResult {
  const surface = requireSurface(sampler, geo)
  requirePositive('gridSpacingM', gridSpacingM)
  if (!Number.isFinite(referenceElevationM)) {
    throw new RangeError('referenceElevationM must be a finite value')
  }
  if (polygon.length < 3) {
    return {
      cut_m3: 0, fill_m3: 0, net_m3: 0, cut_yd3: 0, fill_yd3: 0, net_yd3: 0,
      sampleCount: 0, cellCount: 0, gridSpacingM, referenceElevationM,
    }
  }

  const corners = polygon.map((p) => sceneToMetres(p, surface.geo))
  const minE = Math.min(...corners.map((c) => c.east))
  const maxE = Math.max(...corners.map((c) => c.east))
  const minN = Math.min(...corners.map((c) => c.north))
  const maxN = Math.max(...corners.map((c) => c.north))

  // Even-odd ray casting
  function pointInPolygon(east: number, north: number): boolean {
    let inside = false
    corners.forEach((a, i) => {
      const b = corners[(i + 1) % corners.length]!
      if ((a.north > north) !== (b.north > north)) {
        const crossing = a.east + ((north - a.north) * (b.east - a.east)) / (b.north - a.north)
        if (east < crossing) inside = !inside
      }
    })
    return inside
  }

  let cut = 0
  let fill = 0
  let sampleCount = 0
  let cellCount = 0
  const cellArea = gridSpacingM * gridSpacingM

  // Offset by half grid spacing so samples are cell centers
  for (let east = minE + gridSpacingM / 2; east <= maxE; east += gridSpacingM) {
    for (let north = minN + gridSpacingM / 2; north <= maxN; north += gridSpacingM) {
      if (!pointInPolygon(east, north)) continue
      cellCount++
      const elevation = surface.sampler(metresToScene({ east, north, height: 0 }, surface.geo))
      if (elevation === null) continue
      const diff = elevation - referenceElevationM
      if (diff > 0) cut += diff * cellArea
      else fill += -diff * cellArea
      sampleCount++
    }
  }

  return {
    cut_m3: cut,
    fill_m3: fill,
    net_m3: cut - fill,
    cut_yd3: cut * M3_TO_YD3,
    fill_yd3: fill * M3_TO_YD3,
    net_yd3: (cut - fill) * M3_TO_YD3,
    sampleCount,
    cellCount,
    gridSpacingM,
    referenceElevationM,
  }
}

/** Share of the outline, and of the area inside it, that must have surface data. */
export const MIN_SURFACE_COVERAGE = 0.8

/**
 * The level base cut and fill are measured from: the mean surface elevation (m)
 * along the whole outline. Null when too much of the outline has no surface data,
 * because a base from the remaining part would shift every m³ by the same error.
 */
export function boundaryReferenceElevation(
  polygon: readonly WorldPoint3[],
  sampler: SurfaceSampler,
  geo: GeoTransform,
  spacingM = 0.5,
): number | null {
  if (polygon.length < 3) return null
  // The closing sample repeats the first one.
  const outline = sampleProfile([...polygon, ...polygon.slice(0, 1)], sampler, geo, spacingM).slice(0, -1)
  const heights = outline.map((s) => s.elevation).filter((h): h is number => h !== null)
  if (heights.length < MIN_SURFACE_COVERAGE * outline.length) return null
  return heights.reduce((sum, h) => sum + h, 0) / heights.length
}
