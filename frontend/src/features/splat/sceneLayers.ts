import { useCallback, useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { useToast } from '../../shared/hooks/useToast'
import { SEMANTIC_CLASS_COLORS } from '../../types/api'
import type { Annotation, CoverageGapCell, GeoTransform } from '../../types/api'
import { addOverlay } from './plyViewer'
import { measureDrawing } from './measureDrawing'
import type { MeasureMode } from './measureDrawing'
import type { SplatViewerHandle } from './plyViewer'
import { SEMANTIC_CLASS_NAMES } from './types'
import type { MeasurePoint, SemanticOverlay } from './types'
import { gpsToWorld } from './useViewerCoords'

/** One report per viewer: all four layers fail together when three.js cannot be loaded. */
export function useLayerLoadFailure() {
  const { addToast } = useToast()
  const reported = useRef(false)
  return useCallback(() => {
    if (reported.current) return
    reported.current = true
    addToast('Could not load the 3D drawing library, so overlays are not shown. Reload the page to try again.', 'error')
  }, [addToast])
}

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

export function useMeasurementLayer({ viewerRef, viewerReady, onLoadError, points, mode }: {
  viewerRef: React.RefObject<SplatViewerHandle | null>
  viewerReady: boolean
  onLoadError: () => void
  points: MeasurePoint[]
  mode: MeasureMode | null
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
      const measured = await measureDrawing(points, mode)
      if (measured?.kind === 'distance') {
        const slope = Math.hypot(measured.value, points.at(-1)!.gps!.alt - points[0]!.gps!.alt)
        const format = (m: number) => m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${m.toFixed(1)} m`
        labelText = `${format(measured.value)} horizontal, ${format(slope)} slope`
      } else if (measured) {
        const { value } = measured
        labelText = `${value >= 10000 ? `${(value / 10000).toFixed(2)} ha` : `${value.toFixed(0)} m²`} horizontal`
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
    }, () => { if (!cancelled) onLoadError() })

    return () => {
      cancelled = true
      remove?.()
    }
  }, [viewerRef, points, mode, viewerReady, onLoadError])
}

// ---------------------------------------------------------------------------
// Coverage gap constants
// ---------------------------------------------------------------------------

export const GAP_COLORS: { sparse: number; thin: number; very_sparse: number; [level: string]: number } = {
  sparse: 0xeab308,
  thin: 0xf97316,
  very_sparse: 0xef4444,
}

const GAP_OPACITY: Record<string, number> = {
  sparse: 0.35,
  thin: 0.35,
  very_sparse: 0.40,
}

export function useCoverageGapLayer({ viewerRef, viewerReady, onLoadError, coverageGaps, showCoverageGaps }: {
  viewerRef: RefObject<SplatViewerHandle | null>
  viewerReady: boolean
  onLoadError: () => void
  coverageGaps: CoverageGapCell[] | null
  showCoverageGaps: boolean
}) {
  // Coverage gap meshes
  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer?.threeScene) return
    if (!coverageGaps || !showCoverageGaps || coverageGaps.length === 0) return

    let remove: (() => void) | null = null
    let cancelled = false
    void import('three').then((THREE) => {
      if (cancelled) return
      const group = new THREE.Group()
      const matrix = new THREE.Matrix4()
      for (const level of new Set(coverageGaps.map((cell) => cell.level))) {
        const cells = coverageGaps.filter((cell) => cell.level === level)
        const mat = new THREE.MeshBasicMaterial({
          color: GAP_COLORS[level] ?? 0xffffff,
          transparent: true,
          opacity: GAP_OPACITY[level] ?? 0.35,
          depthWrite: false,
        })
        const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), mat, cells.length)
        cells.forEach(({ x, y, z, size }, i) => {
          // The cell's x, y, z are its lowest corner; a box is placed by its centre.
          matrix.makeScale(size, size, size).setPosition(x + size / 2, y + size / 2, z + size / 2)
          mesh.setMatrixAt(i, matrix)
        })
        group.add(mesh)
      }
      remove = addOverlay(viewer, group)
    }, () => { if (!cancelled) onLoadError() })

    return () => {
      cancelled = true
      remove?.()
    }
  }, [viewerRef, coverageGaps, showCoverageGaps, viewerReady, onLoadError])
}

export function useSemanticLayer({ viewerRef, viewerReady, onLoadError, semanticOverlay, showSemanticOverlay, visibleSemanticClasses }: {
  viewerRef: RefObject<SplatViewerHandle | null>
  viewerReady: boolean
  onLoadError: () => void
  semanticOverlay: SemanticOverlay | null
  showSemanticOverlay: boolean
  visibleSemanticClasses: Set<number>
}) {
  // Semantic overlay point groups
  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer?.threeScene) return
    if (!semanticOverlay || !showSemanticOverlay || semanticOverlay.points.length === 0) return
    let remove: (() => void) | null = null
    let cancelled = false
    void import('three').then((THREE) => {
      if (cancelled) return
      const group = new THREE.Group()
      for (const [classIndex, className] of SEMANTIC_CLASS_NAMES.entries()) {
        if (!visibleSemanticClasses.has(classIndex)) continue
        const points = semanticOverlay.points.filter((pt) => pt.label === classIndex)
        if (points.length === 0) continue
        const positions = new Float32Array(points.length * 3)
        points.forEach((pt, idx) => {
          positions[idx * 3] = pt.x
          positions[idx * 3 + 1] = pt.y
          positions[idx * 3 + 2] = pt.z
        })
        const geo = new THREE.BufferGeometry()
        geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
        const mat = new THREE.PointsMaterial({
          color: SEMANTIC_CLASS_COLORS[className],
          size: 0.05,
          transparent: true,
          opacity: 0.88,
          depthWrite: false,
        })
        const cloud = new THREE.Points(geo, mat)
        group.add(cloud)
      }
      remove = addOverlay(viewer, group)
    }, () => { if (!cancelled) onLoadError() })
    return () => {
      cancelled = true
      remove?.()
    }
  }, [viewerRef, semanticOverlay, showSemanticOverlay, visibleSemanticClasses, viewerReady, onLoadError])
}

export function useAnnotationLayer({ viewerRef, viewerReady, onLoadError, annotations, geoTransform }: {
  viewerRef: RefObject<SplatViewerHandle | null>
  viewerReady: boolean
  onLoadError: () => void
  annotations: Annotation[]
  geoTransform: GeoTransform | undefined
}) {
  // Annotation sprites
  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer?.threeScene) return
    if (!annotations.length || !geoTransform) return

    let remove: (() => void) | null = null
    let cancelled = false
    void import('three').then(async (THREE) => {
      if (cancelled) return
      const group = new THREE.Group()

      for (const ann of annotations) {
        const wp = gpsToWorld({ lat: ann.lat, lon: ann.lon, alt: ann.alt_m }, geoTransform)
        if (!wp) continue

        // Draw label on a canvas texture
        const canvas = document.createElement('canvas')
        canvas.width = 256
        canvas.height = 64
        const ctx = canvas.getContext('2d')!
        ctx.fillStyle = ann.color
        ctx.roundRect(4, 4, canvas.width - 8, canvas.height - 8, 8)
        ctx.fill()
        ctx.fillStyle = '#ffffff'
        ctx.font = 'bold 24px sans-serif'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(ann.label, canvas.width / 2, canvas.height / 2)

        const texture = new THREE.CanvasTexture(canvas)
        const mat = new THREE.SpriteMaterial({ map: texture, depthTest: false })
        const sprite = new THREE.Sprite(mat)
        sprite.position.set(wp.x, wp.y, wp.z)
        sprite.scale.set(0.5, 0.125, 1)
        group.add(sprite)
      }

      remove = addOverlay(viewer, group)
    }, () => { if (!cancelled) onLoadError() })

    return () => {
      cancelled = true
      remove?.()
    }
  }, [viewerRef, annotations, geoTransform, viewerReady, onLoadError])
}
