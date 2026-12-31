import { useCallback, useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { useToast } from '../../shared/hooks/useToast'
import { PLAIN_MARK } from '../../shared/marks'
import { SEMANTIC_CLASS_COLORS } from '../../types/api'
import type { Annotation, CoverageGapCell, GeoTransform } from '../../types/api'
import { addOverlay } from './plyViewer'
import { formatMeasure, measureDrawing } from './measureDrawing'
import type { MeasureMode, SavedMeasurement } from './measureDrawing'
import type { SplatViewerHandle } from './plyViewer'
import { SEMANTIC_CLASS_NAMES } from './types'
import type { MeasurePoint, SemanticOverlay } from './types'
import { gpsToWorld } from './useViewerCoords'

/** One report per viewer: all layers fail together when three.js cannot be loaded. */
export function useLayerLoadFailure() {
  const { addToast } = useToast()
  const reported = useRef(false)
  return useCallback(() => {
    if (reported.current) return
    reported.current = true
    addToast('Could not load the 3D drawing library, so overlays are not shown. Reload the page to try again.', 'error')
  }, [addToast])
}

/** Everything three.js draws is loaded with it, on demand. */
const loadMarks = () => import('./sceneMarks')

/** What is being measured now. */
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
    void loadMarks().then(async ({ measurementMark }) => {
      const measured = await measureDrawing(points, mode)
      if (cancelled) return
      let label = ''
      if (measured) label = `${formatMeasure(measured.value, measured.unit)} horizontal`
      if (measured?.kind === 'distance') {
        const slope = Math.hypot(measured.value, points.at(-1)!.gps!.alt - points[0]!.gps!.alt)
        label += `, ${formatMeasure(slope, 'm')} slope`
      }
      remove = addOverlay(viewer, measurementMark(points, mode === 'measure-area' || mode === 'measure-volume', label))
    }, () => { if (!cancelled) onLoadError() })

    return () => {
      cancelled = true
      remove?.()
    }
  }, [viewerRef, points, mode, viewerReady, onLoadError])
}

/** The saved measurements, each with its name and value. */
export function useSavedLayer({ viewerRef, viewerReady, onLoadError, saved }: {
  viewerRef: React.RefObject<SplatViewerHandle | null>
  viewerReady: boolean
  onLoadError: () => void
  saved: SavedMeasurement[]
}) {
  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer?.threeScene || saved.length === 0) return

    let remove: (() => void) | null = null
    let cancelled = false
    void Promise.all([import('three'), loadMarks()]).then(([THREE, { measurementMark }]) => {
      if (cancelled) return
      const group = new THREE.Group()
      for (const { kind, label, value, unit, points } of saved) {
        const corners = points.map(({ x, y, z, lat, lon, alt }): MeasurePoint => ({
          worldPos: { x, y, z }, gps: lat != null && lon != null ? { lat, lon, alt: alt ?? 0 } : null,
        }))
        const words = [label, value !== null && unit ? formatMeasure(value, unit) : null]
        group.add(measurementMark(corners, kind === 'area', words.filter(Boolean).join(' ')))
      }
      remove = addOverlay(viewer, group)
    }, () => { if (!cancelled) onLoadError() })

    return () => {
      cancelled = true
      remove?.()
    }
  }, [viewerRef, saved, viewerReady, onLoadError])
}

/** How thin the coverage is: data, so these are not colours of the interface. */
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
          color: GAP_COLORS[level] ?? PLAIN_MARK,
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
    void Promise.all([import('three'), loadMarks()]).then(([THREE, { labelMark }]) => {
      if (cancelled) return
      const group = new THREE.Group()
      for (const { label, color, lat, lon, alt_m } of annotations) {
        const place = gpsToWorld({ lat, lon, alt: alt_m }, geoTransform)
        if (!place) continue
        const mark = labelMark(label, color)
        mark.position.set(place.x, place.y, place.z)
        group.add(mark)
      }
      remove = addOverlay(viewer, group)
    }, () => { if (!cancelled) onLoadError() })

    return () => {
      cancelled = true
      remove?.()
    }
  }, [viewerRef, annotations, geoTransform, viewerReady, onLoadError])
}
