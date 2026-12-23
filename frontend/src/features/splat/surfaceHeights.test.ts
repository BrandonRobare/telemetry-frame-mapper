// level: unit; area: reconstruction-splat
import { afterEach, describe, expect, it, vi } from 'vitest'
import { measureProfile, measureVolume, pickSurfacePoint, prefetchedSampler } from './surfaceHeights'
import { metresToScene, sceneToMetres } from './useViewerCoords'
import { jsonResponse } from '../../test/api'
import type { GeoTransform } from '../../types/api'

const [c, s] = [Math.cos(1.1), Math.sin(1.1)]
// 2.5 m per unit, tilted 63° so that no two scene axes span the ground.
const GEO: GeoTransform = {
  scale: 2.5,
  rotation: [[1, 0, 0], [0, c, -s], [0, s, c]],
  translation: [3, 4, 5],
  utm_zone: '17N',
  utm_origin: [500000, 4000000],
}

type Surface = (east: number, north: number) => number | null
const ground = (east: number, north: number) => metresToScene({ east, north, height: 30 }, GEO)

function serve(surface: Surface) {
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const { points } = JSON.parse(String(init.body)) as { points: [number, number, number][] }
    return jsonResponse({
      median_height_m: 0,
      heights_m: points.map(([x, y, z]) => {
        const m = sceneToMetres({ x, y, z }, GEO)
        return surface(m.east, m.north)
      }),
    })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const square = (half: number) =>
  [ground(-half, -half), ground(half, -half), ground(half, half), ground(-half, half)]

afterEach(() => vi.unstubAllGlobals())

describe('measureVolume', () => {
  it('measures a box of known size through a tilted, scaled transform', async () => {
    // 6 × 4 × 2 m on ground at 10 m: 48 m³.
    const fetchMock = serve((e, n) => (Math.abs(e) < 3 && Math.abs(n) < 2 ? 12 : 10))
    const volume = await measureVolume(7, square(5), GEO)
    expect(volume.referenceElevationM).toBeCloseTo(10, 9)
    expect(volume.cut_m3).toBeCloseTo(48, 6)
    expect(volume.fill_m3).toBeCloseTo(0, 6)
    expect(volume.sampleCount).toBe(volume.cellCount)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]![0]).toBe('/reconstruction/7/surface-heights')
  })

  it('balances cut and fill on a plain slope', async () => {
    serve((e) => 10 + 0.2 * e)
    const volume = await measureVolume(7, square(5), GEO)
    // Two wedges of ½ · 5 m · 1 m · 10 m.
    expect(volume.cut_m3).toBeCloseTo(25, 1)
    expect(volume.net_m3).toBeCloseTo(0, 6)
  })

  it('keeps a big outline within the request limit by coarsening the grid', async () => {
    const fetchMock = serve(() => 10)
    const volume = await measureVolume(7, square(500), GEO)
    expect(volume.gridSpacingM).toBeCloseTo(10, 6)
    const { points } = JSON.parse(String(fetchMock.mock.calls[0]![1].body))
    expect(points.length).toBeLessThan(20_000)
  })

  it('refuses when too little of the area or of its outline has surface data', async () => {
    serve((e, n) => (Math.hypot(e, n) < 3 ? null : 10))
    await expect(measureVolume(7, square(5), GEO)).rejects.toThrow(/only 71% of the outlined area/)
    serve((e) => (e < 0 ? null : 10))
    await expect(measureVolume(7, square(5), GEO)).rejects.toThrow(/base height/)
  })

  it('reports the covered share when a little is missing', async () => {
    serve((e, n) => (Math.hypot(e, n) < 1 ? null : 10))
    const volume = await measureVolume(7, square(5), GEO)
    expect(volume.sampleCount / volume.cellCount).toBeCloseTo(1 - Math.PI / 100, 2)
  })

  it('rejects an outline without an area', async () => {
    await expect(measureVolume(7, [ground(0, 0), ground(4, 0), ground(4, 0)], GEO))
      .rejects.toThrow(/three separate corners/)
  })
})

describe('measureProfile', () => {
  it('reports horizontal metres, sampled heights and gaps', async () => {
    serve((e) => (e > 4 && e < 6 ? null : 10 + e))
    const samples = await measureProfile(7, [ground(0, 0), ground(10, 0)], GEO)
    expect(samples.at(-1)!.distance_m).toBeCloseTo(10, 9)
    expect(samples[0]!.elevation).toBeCloseTo(10, 9)
    expect(samples.at(-1)!.elevation).toBeCloseTo(20, 9)
    const missing = samples.filter((p) => p.elevation === null)
    expect(missing.length).toBeGreaterThan(15)
    expect(missing.every((p) => p.distance_m > 3.9 && p.distance_m < 6.1)).toBe(true)
  })
})

describe('pickSurfacePoint', () => {
  const ray = { origin: { x: 1, y: 2, z: 3 }, direction: { x: 0, y: 0.6, z: 0.8 } }

  it('sends the line of sight and returns the point the server found', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ point: [4, 5, 6] }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await pickSurfacePoint(7, ray)).toEqual({ x: 4, y: 5, z: 6 })
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('/reconstruction/7/surface-point')
    expect(JSON.parse(String(init?.body))).toEqual({ origin: [1, 2, 3], direction: [0, 0.6, 0.8] })
  })

  it('refuses instead of making up a point, and passes on what the server says', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ point: null })))
    await expect(pickSurfacePoint(7, ray)).rejects.toThrow(/no reconstructed surface under that click/)
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ detail: 'Splat file not found' }, 404)))
    await expect(pickSurfacePoint(7, ray)).rejects.toThrow('Splat file not found')
  })
})

describe('prefetchedSampler', () => {
  it('fails loudly instead of answering for a point it has no height for', () => {
    const sampler = prefetchedSampler([{ x: 1, y: 2, z: 3 }], [null])
    expect(sampler({ x: 1, y: 2, z: 3 })).toBeNull()
    expect(() => sampler({ x: 0, y: 0, z: 0 })).toThrow(/not fetched/)
    expect(() => prefetchedSampler([{ x: 1, y: 2, z: 3 }], [])).toThrow(/wrong number/)
  })
})
