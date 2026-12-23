import { useEffect } from 'react'
import { addOverlay } from './plyViewer'
import type { PlyViewer } from './plyViewer'
import type { MeasurePoint } from './types'

function makeLabelTexture(text: string): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(256, text.length * 13)
  canvas.height = 48
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = 'rgba(0,0,0,0.7)'
  ctx.roundRect(2, 2, canvas.width - 4, canvas.height - 4, 6)
  ctx.fill()
  ctx.fillStyle = '#ffffff'
  ctx.font = 'bold 22px sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, canvas.width / 2, canvas.height / 2)
  return canvas
}

export function useMeasurementLayer({ viewerRef, viewerReady, points, mode }: {
  viewerRef: React.RefObject<PlyViewer | null>
  viewerReady: boolean
  points: MeasurePoint[]
  mode: 'measure-dist' | 'measure-area' | 'measure-profile' | 'measure-volume' | null
}) {
  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer?.threeScene || points.length === 0) return

    let remove: (() => void) | null = null
    let cancelled = false
    void import('three').then(async (THREE) => {
      if (cancelled) return

      const group = new THREE.Group()

      const positions = points.map((p) => new THREE.Vector3(p.worldPos.x, p.worldPos.y, p.worldPos.z))
      const corners = new THREE.BufferGeometry().setFromPoints(positions)
      const isPolygon = (mode === 'measure-area' || mode === 'measure-volume') && positions.length >= 3

      // Line through all points
      if (positions.length >= 2) {
        if (isPolygon) positions.push(positions[0]!) // close the polygon
        const geom = new THREE.BufferGeometry().setFromPoints(positions)
        const mat = new THREE.LineDashedMaterial({ color: 0xfacc15, dashSize: 0.1, gapSize: 0.05, linewidth: 1 })
        const line = new THREE.Line(geom, mat)
        line.computeLineDistances()
        group.add(line)
      }

      // A dot on each point, so the first click shows before there is a line.
      group.add(new THREE.Points(
        corners, new THREE.PointsMaterial({ color: 0xfacc15, size: 7, sizeAttenuation: false }),
      ))

      // Polygon fill
      if (isPolygon) {
        // Triangulate on the ground (lon/lat, or scene XZ without a geo-transform),
        // then place the corners where they were clicked.
        const origin = points[0]?.gps
        const outline = points.map((p) => p.gps && origin
          ? new THREE.Vector2(p.gps.lon - origin.lon, p.gps.lat - origin.lat)
          : new THREE.Vector2(p.worldPos.x, p.worldPos.z))
        const fillGeo = corners.clone()
        fillGeo.setIndex(THREE.ShapeUtils.triangulateShape(outline, []).flat())
        const fillMat = new THREE.MeshBasicMaterial({
          color: 0xfacc15, transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthWrite: false,
        })
        group.add(new THREE.Mesh(fillGeo, fillMat))
      }

      // Label sprite
      let labelText = ''
      const first = points[0]
      const last = points.at(-1)
      if (mode === 'measure-dist' && points.length >= 2 && first && last) {
        if (first.gps && last.gps) {
          const distance = await import('@turf/distance').then(({ default: turfDist }) =>
            turfDist(
              [first.gps!.lon, first.gps!.lat],
              [last.gps!.lon, last.gps!.lat],
              { units: 'meters' },
            )
          )
          const slope = Math.hypot(distance, last.gps.alt - first.gps.alt)
          const format = (m: number) => m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${m.toFixed(1)} m`
          labelText = `${format(distance)} horizontal, ${format(slope)} slope`
        } else {
          const dx = last.worldPos.x - first.worldPos.x
          const dy = last.worldPos.y - first.worldPos.y
          const dz = last.worldPos.z - first.worldPos.z
          const distance = Math.sqrt(dx * dx + dy * dy + dz * dz)
          labelText = `${distance.toFixed(1)} scene units ⚠`
        }
      } else if (mode === 'measure-area' && points.length >= 3) {
        if (points.every((point) => point.gps)) {
          const area = await import('@turf/area').then(({ default: turfArea }) => {
            const coords = [...points.map((p): [number, number] => [p.gps!.lon, p.gps!.lat])]
            coords.push(coords[0]!)
            return turfArea({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [coords] }, properties: {} })
          })
          labelText = `${area >= 10000 ? `${(area / 10000).toFixed(2)} ha` : `${area.toFixed(0)} m²`} horizontal`
        } else {
          let doubleArea = 0
          for (let i = 0; i < points.length; i += 1) {
            const current = points[i]!.worldPos
            const next = points[(i + 1) % points.length]!.worldPos
            doubleArea += current.x * next.z - next.x * current.z
          }
          labelText = `${(Math.abs(doubleArea) / 2).toFixed(0)} scene units² ⚠`
        }
      }

      const mid = positions[Math.floor((positions.length - 1) / 2)]
      if (labelText && mid) {
        const label = makeLabelTexture(labelText)
        const tex = new THREE.CanvasTexture(label)
        const spriteMat = new THREE.SpriteMaterial({ map: tex, depthTest: false })
        const sprite = new THREE.Sprite(spriteMat)
        sprite.position.copy(mid)
        sprite.scale.set(0.6 * (label.width / 256), 0.12, 1)
        group.add(sprite)
      }

      const removeGroup = addOverlay(viewer, group)
      if (cancelled) removeGroup()
      else remove = removeGroup
    })

    return () => {
      cancelled = true
      remove?.()
    }
  }, [viewerRef, points, mode, viewerReady])
}

// ---------------------------------------------------------------------------
// Coverage gap constants
// ---------------------------------------------------------------------------

export const GAP_COLORS: { sparse: number; thin: number; very_sparse: number; [level: string]: number } = {
  sparse: 0xeab308,
  thin: 0xf97316,
  very_sparse: 0xef4444,
}

export const GAP_OPACITY: Record<string, number> = {
  sparse: 0.35,
  thin: 0.35,
  very_sparse: 0.40,
}
