import { useEffect } from 'react'
import { latLngBounds } from 'leaflet'
import { useMap } from 'react-leaflet'
import { prefersReducedMotion } from '../../shared/motion/reducedMotion'
import { useMapStore } from '../../shared/stores/mapStore'
import type { Footprint } from '../../types/api'

/* A hidden panel has no size. Measuring only when there is one keeps the position
   while the map is hidden, and catches it up when it is shown or resized. */
export function TrackSize() {
  const map = useMap()
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    const container = map.getContainer()
    const observer = new ResizeObserver(() => {
      if (container.clientWidth && container.clientHeight) map.invalidateSize({ animate: false })
    })
    observer.observe(container)
    return () => observer.disconnect()
  }, [map])
  return null
}

/** Follows the 3D camera while the scene is beside the map. */
export function FollowCamera() {
  const map = useMap()
  useEffect(() => useMapStore.subscribe(({ syncedViewport: view }, previous) => {
    if (view && view !== previous.syncedViewport && view.source === '3d') {
      map.setView([view.lat, view.lon], view.zoom, { animate: false })
    }
  }), [map])
  return null
}

/** Brings the chosen footprint into view. */
export function ShowSelected({ footprint }: { footprint: Footprint }) {
  const map = useMap()
  useEffect(() => {
    try {
      const ring = (JSON.parse(footprint.geom_geojson ?? '') as { coordinates: number[][][] }).coordinates[0]!
      const centre = latLngBounds(ring.map(([lon, lat]): [number, number] => [lat!, lon!])).getCenter()
      map.panInside(centre, { padding: [40, 40], animate: !prefersReducedMotion() })
    } catch {
      // A footprint that is not drawn has nowhere to go.
    }
  }, [map, footprint])
  return null
}
