// @vitest-environment jsdom
import { useRef } from 'react'
import { describe, it, expect } from 'vitest'
import { renderHook } from '@testing-library/react'
import { PerspectiveCamera } from 'three'
import {
  gpsToWorld,
  groundPlane,
  metresPerSceneUnit,
  metresToScene,
  pointOnPlane,
  sceneToMetres,
  useRayCast,
  worldToGps,
} from './useViewerCoords'
import type { LocatePoint } from './useViewerCoords'
import type { GeoTransform } from '../../types/api'

const IDENTITY: GeoTransform = {
  scale: 1,
  rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  translation: [0, 0, 0],
  utm_zone: '17N',
  utm_origin: [500000, 3900000],
}

describe('worldToGps', () => {
  it('maps world origin to utm_origin lat/lon', () => {
    const result = worldToGps({ x: 0, y: 0, z: 0 }, IDENTITY)
    expect(result).not.toBeNull()
    // UTM zone 17N origin (500000E, 3900000N) maps to roughly lat ~35.2, lon ~-81.0
    // We don't assert exact values — just that we get finite numbers in range
    expect(result!.lat).toBeGreaterThan(30)
    expect(result!.lat).toBeLessThan(40)
    expect(result!.lon).toBeGreaterThan(-90)
    expect(result!.lon).toBeLessThan(-70)
    expect(result!.alt).toBeCloseTo(0, 5)
  })

  it('returns null for unknown utm_zone', () => {
    const geo: GeoTransform = { ...IDENTITY, utm_zone: 'unknown' }
    expect(worldToGps({ x: 0, y: 0, z: 0 }, geo)).toBeNull()
  })

  it('allows callers to fall back to scene-unit measurements for unknown utm_zone', () => {
    const geo: GeoTransform = { ...IDENTITY, utm_zone: 'unknown' }
    expect(worldToGps({ x: 3, y: 0, z: 4 }, geo)).toBeNull()
    expect(Math.hypot(3, 0, 4)).toBe(5)
  })

  it('offsets in world space shift lon/lat correctly', () => {
    const base = worldToGps({ x: 0, y: 0, z: 0 }, IDENTITY)!
    const east = worldToGps({ x: 1000, y: 0, z: 0 }, IDENTITY)!
    // +1000m easting → greater longitude
    expect(east.lon).toBeGreaterThan(base.lon)
    expect(east.lat).toBeCloseTo(base.lat, 2)
  })

  it('applies scale correctly', () => {
    const geo: GeoTransform = { ...IDENTITY, scale: 2 }
    const single = worldToGps({ x: 500, y: 0, z: 0 }, IDENTITY)!
    const scaled = worldToGps({ x: 500, y: 0, z: 0 }, geo)!
    // scale=2 means world x=500 maps to utm easting offset of 1000 → further east
    expect(scaled.lon).toBeGreaterThan(single.lon)
  })

  it('handles southern hemisphere (S zone)', () => {
    const geo: GeoTransform = { ...IDENTITY, utm_zone: '18S', utm_origin: [500000, 6000000] }
    const result = worldToGps({ x: 0, y: 0, z: 0 }, geo)
    expect(result).not.toBeNull()
    expect(result!.lat).toBeLessThan(0)
  })
})

describe('gpsToWorld', () => {
  it('round-trips worldToGps → gpsToWorld within float tolerance', () => {
    const world = { x: 123.45, y: 0, z: -67.89 }
    const gps = worldToGps(world, IDENTITY)!
    const back = gpsToWorld(gps, IDENTITY)!
    expect(back.x).toBeCloseTo(world.x, 3)
    expect(back.y).toBeCloseTo(world.y, 3)
    expect(back.z).toBeCloseTo(world.z, 3)
  })

  it('returns null for unknown utm_zone', () => {
    const geo: GeoTransform = { ...IDENTITY, utm_zone: 'unknown' }
    expect(gpsToWorld({ lat: 35, lon: -81, alt: 100 }, geo)).toBeNull()
  })

  it('round-trips at non-zero translation', () => {
    const geo: GeoTransform = { ...IDENTITY, translation: [100, 200, 50] }
    const world = { x: 50, y: 0, z: 30 }
    const gps = worldToGps(world, geo)!
    const back = gpsToWorld(gps, geo)!
    expect(back.x).toBeCloseTo(world.x, 3)
    expect(back.y).toBeCloseTo(world.y, 3)
    expect(back.z).toBeCloseTo(world.z, 3)
  })
})

// Same transform as tests/backend/test_surface_heights.py: no scene axis is near vertical.
const TILTED: GeoTransform = {
  scale: 3.7,
  rotation: tiltedRotation(0.7, -0.5, 2.2),
  translation: [12, -8, 41.5],
  utm_zone: '17N',
  utm_origin: [500000, 4000000],
}

function tiltedRotation(yaw: number, pitch: number, roll: number): GeoTransform['rotation'] {
  const [cy, cp, cr] = [yaw, pitch, roll].map(Math.cos)
  const [sy, sp, sr] = [yaw, pitch, roll].map(Math.sin)
  return [
    [cy! * cp!, cy! * sp! * sr! - sy! * cr!, cy! * sp! * cr! + sy! * sr!],
    [sy! * cp!, sy! * sp! * sr! + cy! * cr!, sy! * sp! * cr! - cy! * sr!],
    [-sp!, cp! * sr!, cp! * cr!],
  ]
}

describe('sceneToMetres', () => {
  it('round-trips through a scaled, rotated and tilted transform', () => {
    const metres = { east: 3, north: -4, height: 17 }
    const back = sceneToMetres(metresToScene(metres, TILTED), TILTED)
    expect(back.east).toBeCloseTo(3, 9)
    expect(back.north).toBeCloseTo(-4, 9)
    expect(back.height).toBeCloseTo(17, 9)
  })
})

describe('groundPlane', () => {
  it('is level at height 0 m however the scene is tilted', () => {
    const { normal, constant } = groundPlane(TILTED)
    for (const [east, north] of [[0, 0], [30, 5], [-12, 40]] as const) {
      const p = metresToScene({ east, north, height: 0 }, TILTED)
      expect(normal[0] * p.x + normal[1] * p.y + normal[2] * p.z + constant).toBeCloseTo(0, 9)
    }
  })

  it('falls back to scene Y = 0 without a usable geo-transform', () => {
    const flat = { normal: [0, 1, 0], constant: 0 }
    expect(groundPlane(undefined)).toEqual(flat)
    expect(groundPlane({ ...TILTED, utm_zone: 'unknown' })).toEqual(flat)
  })
})

describe('pointOnPlane', () => {
  const down = { x: 0, y: -1, z: 0 }
  it('refuses a ray that is parallel to the plane or points away from it', () => {
    const plane = groundPlane(undefined)
    expect(pointOnPlane({ origin: { x: 1, y: 2, z: 3 }, direction: down }, plane)).toEqual({ x: 1, y: 0, z: 3 })
    for (const direction of [{ x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }]) {
      expect(() => pointOnPlane({ origin: { x: 1, y: 2, z: 3 }, direction }, plane)).toThrow(/flat plane/)
    }
  })
})

describe('metresPerSceneUnit', () => {
  it('is the geo-transform scale for a georeferenced reconstruction', () => {
    expect(metresPerSceneUnit({ ...IDENTITY, scale: 2.5 })).toBe(2.5)
  })

  it('is null when there is no geo-transform, so nothing is labelled in metres', () => {
    expect(metresPerSceneUnit(undefined)).toBeNull()
    expect(metresPerSceneUnit(null)).toBeNull()
  })

  it("is null for the local-frame placeholder's 'unknown' UTM zone", () => {
    expect(metresPerSceneUnit({ ...IDENTITY, utm_zone: 'unknown' })).toBeNull()
  })

  it('is null for a degenerate scale', () => {
    expect(metresPerSceneUnit({ ...IDENTITY, scale: 0 })).toBeNull()
    expect(metresPerSceneUnit({ ...IDENTITY, scale: -1 })).toBeNull()
    expect(metresPerSceneUnit({ ...IDENTITY, scale: Number.NaN })).toBeNull()
  })
})

// #664: SplatCanvas keeps `castRay` in the dependency array of the effect that
// wires the canvas click/dblclick listeners. An unmemoized `castRay` gets a new
// identity every render, so those listeners were torn down and re-attached on
// every render — which, while orbiting, is every pointer move.
describe('useRayCast', () => {
  function useSubject(locate: LocatePoint, viewer: { camera: PerspectiveCamera } | null = null, container: unknown = null) {
    const viewerRef = useRef(viewer)
    const containerRef = useRef(container as HTMLDivElement | null)
    return useRayCast(viewerRef, containerRef, locate)
  }

  it('keeps castRay identity stable across re-renders', () => {
    const locate = () => ({ x: 0, y: 0, z: 0 })
    const { result, rerender } = renderHook((props) => useSubject(props.locate), {
      initialProps: { locate },
    })

    const first = result.current.castRay
    rerender({ locate })
    rerender({ locate })

    expect(result.current.castRay).toBe(first)
  })

  it('rebuilds castRay when clicks land on something else', () => {
    const { result, rerender } = renderHook((props) => useSubject(props.locate), {
      initialProps: { locate: (): { x: number; y: number; z: number } => ({ x: 0, y: 0, z: 0 }) },
    })

    const first = result.current.castRay
    rerender({ locate: () => ({ x: 1, y: 0, z: 0 }) })

    expect(result.current.castRay).not.toBe(first)
  })

  it('puts a click from straight above on the ground under the camera', async () => {
    const eye = metresToScene({ east: 7, north: -3, height: 90 }, TILTED)
    const below = metresToScene({ east: 7, north: -3, height: 0 }, TILTED)
    const camera = new PerspectiveCamera(50, 1, 0.1, 1000)
    camera.position.set(eye.x, eye.y, eye.z)
    camera.lookAt(below.x, below.y, below.z)
    camera.updateMatrixWorld()
    const container = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) }
    const locate: LocatePoint = (ray) => pointOnPlane(ray, groundPlane(TILTED))
    const { result } = renderHook(() => useSubject(locate, { camera }, container))

    const cast = result.current.castRay({ clientX: 50, clientY: 50 } as MouseEvent)
    // The view moves on before the cast is done.
    camera.position.set(0, 0, 0)
    camera.updateMatrixWorld()
    const hit = await cast

    const metres = sceneToMetres(hit!.worldPos, TILTED)
    expect(metres.east).toBeCloseTo(7, 3)
    expect(metres.north).toBeCloseTo(-3, 3)
    expect(metres.height).toBeCloseTo(0, 6)
  })
})
