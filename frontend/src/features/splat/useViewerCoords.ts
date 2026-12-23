import { useCallback } from 'react'
import type { RefObject } from 'react'
import proj4 from 'proj4'
import type { GeoTransform } from '../../types/api'
import type { PlyViewer } from './plyViewer'

// ---------------------------------------------------------------------------
// Coordinate math: COLMAP world space ↔ GPS (WGS-84)
//
// The geo_transform stored on Reconstruction describes how to map from
// COLMAP world coordinates (P_world) to UTM:
//   P_utm = scale * (rotation @ P_world) + translation + [utm_origin[0], utm_origin[1], 0]
// UTM ↔ WGS-84 is handled by proj4.
// ---------------------------------------------------------------------------

interface GpsPoint {
  lat: number
  lon: number
  alt: number
}

interface WorldPoint {
  x: number
  y: number
  z: number
}

function parseUtmZone(utmZone: string): { zone: number; north: boolean } | null {
  const m = utmZone.match(/^(\d+)([NS])$/i)
  if (!m) return null
  return { zone: parseInt(m[1], 10), north: m[2].toUpperCase() === 'N' }
}

function utmToLatLon(
  easting: number,
  northing: number,
  zone: number,
  north: boolean,
): { lat: number; lon: number } {
  const epsg = north ? `EPSG:326${String(zone).padStart(2, '0')}` : `EPSG:327${String(zone).padStart(2, '0')}`
  const [lon, lat] = proj4(epsg, 'EPSG:4326', [easting, northing]) as [number, number]
  return { lat, lon }
}

function latLonToUtm(
  lat: number,
  lon: number,
  zone: number,
  north: boolean,
): { easting: number; northing: number } {
  const epsg = north ? `EPSG:326${String(zone).padStart(2, '0')}` : `EPSG:327${String(zone).padStart(2, '0')}`
  const [easting, northing] = proj4('EPSG:4326', epsg, [lon, lat]) as [number, number]
  return { easting, northing }
}

function matMulVec3(
  rot: [[number, number, number], [number, number, number], [number, number, number]],
  v: [number, number, number],
): [number, number, number] {
  return [
    rot[0][0] * v[0] + rot[0][1] * v[1] + rot[0][2] * v[2],
    rot[1][0] * v[0] + rot[1][1] * v[1] + rot[1][2] * v[2],
    rot[2][0] * v[0] + rot[2][1] * v[1] + rot[2][2] * v[2],
  ]
}

function matTranspose(
  rot: [[number, number, number], [number, number, number], [number, number, number]],
): [[number, number, number], [number, number, number], [number, number, number]] {
  return [
    [rot[0][0], rot[1][0], rot[2][0]],
    [rot[0][1], rot[1][1], rot[2][1]],
    [rot[0][2], rot[1][2], rot[2][2]],
  ]
}

/** Site centre in WGS-84, from the geo-transform's UTM origin.
 *
 * Used to open map panes over the reconstruction rather than a fixed default.
 */
export function geoOriginLatLon(
  geo: GeoTransform | null | undefined,
): { lat: number; lon: number } | null {
  if (!geo?.utm_zone || !geo.utm_origin) return null
  const parsed = parseUtmZone(geo.utm_zone)
  if (!parsed) return null
  return utmToLatLon(geo.utm_origin[0], geo.utm_origin[1], parsed.zone, parsed.north)
}

/** Metres per scene unit (`geo_transform.scale`), or null when the reconstruction
 * isn't georeferenced: no transform, the local-frame placeholder's 'unknown' UTM
 * zone, or a degenerate scale. Scene lengths must be multiplied by this before
 * they are labelled in metres; when it is null, nothing may claim metres.
 */
export function metresPerSceneUnit(geo: GeoTransform | null | undefined): number | null {
  if (!geo || !parseUtmZone(geo.utm_zone)) return null
  return Number.isFinite(geo.scale) && geo.scale > 0 ? geo.scale : null
}

/** A position in metres: east and north from the geo-transform's UTM origin, and height. */
export interface MetricPoint {
  east: number
  north: number
  height: number
}

/** Scene point → metres. Scene axes are tilted, so only here are "level" and "up" defined. */
export function sceneToMetres(p: WorldPoint, geo: GeoTransform): MetricPoint {
  const [e, n, h] = matMulVec3(geo.rotation, [p.x, p.y, p.z])
  return {
    east: geo.scale * e + geo.translation[0],
    north: geo.scale * n + geo.translation[1],
    height: geo.scale * h + geo.translation[2],
  }
}

export function metresToScene(p: MetricPoint, geo: GeoTransform): WorldPoint {
  const [x, y, z] = matMulVec3(matTranspose(geo.rotation), [
    (p.east - geo.translation[0]) / geo.scale,
    (p.north - geo.translation[1]) / geo.scale,
    (p.height - geo.translation[2]) / geo.scale,
  ])
  return { x, y, z }
}

export function worldToGps(world: WorldPoint, geo: GeoTransform): GpsPoint | null {
  const parsed = parseUtmZone(geo.utm_zone)
  if (!parsed) return null

  const { east, north, height } = sceneToMetres(world, geo)
  const { lat, lon } = utmToLatLon(
    east + geo.utm_origin[0], north + geo.utm_origin[1], parsed.zone, parsed.north,
  )
  return { lat, lon, alt: height }
}

export function gpsToWorld(gps: GpsPoint, geo: GeoTransform): WorldPoint | null {
  const parsed = parseUtmZone(geo.utm_zone)
  if (!parsed) return null

  const { easting, northing } = latLonToUtm(gps.lat, gps.lon, parsed.zone, parsed.north)

  return metresToScene(
    { east: easting - geo.utm_origin[0], north: northing - geo.utm_origin[1], height: gps.alt },
    geo,
  )
}

// ---------------------------------------------------------------------------
// Ray-cast hook: canvas click → world position (THREE.Plane intersection)
// ---------------------------------------------------------------------------

export interface RayCastResult {
  worldPos: { x: number; y: number; z: number }
  screenPos: { x: number; y: number }
}

/** The plane normal · p + constant = 0 in scene coordinates, as THREE.Plane takes it. */
export interface GroundPlane {
  normal: [number, number, number]
  constant: number
}

/**
 * The level plane at `heightM` metres that clicks land on.
 *
 * A scene's axes are tilted arbitrarily (for a straight-down flight the scene's Y axis
 * is horizontal), so the plane's normal comes from the geo-transform's up direction.
 * Without a geo-transform nothing says which way is up, and Y = 0 is used.
 */
export function groundPlane(geo: GeoTransform | null | undefined, heightM = 0): GroundPlane {
  if (!geo || metresPerSceneUnit(geo) === null) return { normal: [0, 1, 0], constant: 0 }
  return { normal: geo.rotation[2], constant: (geo.translation[2] - heightM) / geo.scale }
}

export function useRayCast(
  viewerRef: RefObject<Pick<PlyViewer, 'camera'> | null>,
  containerRef: RefObject<HTMLDivElement | null>,
  plane: GroundPlane,
) {
  // Memoized: consumers keep `castRay` in effect dep arrays, so a fresh
  // identity every render re-attached the canvas listeners on every render (#664).
  const castRay = useCallback(async (e: MouseEvent): Promise<RayCastResult | null> => {
    const viewer = viewerRef.current
    const container = containerRef.current
    if (!viewer || !container) return null

    const THREE = await import('three')
    const camera = viewer.camera
    if (!camera) return null

    const rect = container.getBoundingClientRect()
    const ndcX = ((e.clientX - rect.left) / rect.width) * 2 - 1
    const ndcY = -((e.clientY - rect.top) / rect.height) * 2 + 1

    const raycaster = new THREE.Raycaster()
    raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), camera)

    const target = new THREE.Vector3()
    const hit = raycaster.ray.intersectPlane(
      new THREE.Plane(new THREE.Vector3(...plane.normal), plane.constant), target,
    )
    if (!hit) return null

    return {
      worldPos: { x: target.x, y: target.y, z: target.z },
      screenPos: { x: e.clientX - rect.left, y: e.clientY - rect.top },
    }
  }, [viewerRef, containerRef, plane])

  return { castRay }
}
