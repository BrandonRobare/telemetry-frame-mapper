import { useEffect, useRef } from 'react'
import { circleMarker, geoJSON, layerGroup } from 'leaflet'
import type { Map as LeafletMap, PathOptions } from 'leaflet'
import { useMap, useMapEvents } from 'react-leaflet'
import { isNarrow } from '../../shared/components/useOver'
import { MARK, MARK_LINE, PLAIN_MARK } from '../../shared/marks'
import { prefersReducedMotion } from '../../shared/motion/reducedMotion'
import { useMapStore } from '../../shared/stores/mapStore'
import type { RenderableGeoJSON } from '../../shared/utils/geojson'
import type { Footprint, Image } from '../../types/api'
import { footprintBounds } from './footprintBounds'

/** A photo with a position. */
export type MapPhoto = Image & { latitude: number; longitude: number; used: boolean }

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

/** The part of the map that no panel lies on: the photo card is at the right, or at the bottom. */
function free(map: LeafletMap) {
  const { x, y } = map.getSize()
  return {
    paddingTopLeft: [24, Math.min(72, y / 5)] as [number, number],
    paddingBottomRight: (isNarrow(x, y) ? [24, Math.min(200, y / 3)] : [336, 72]) as [number, number],
    animate: !prefersReducedMotion(),
  }
}

/** Brings the photos into view, once: an import adds more every 1.5 s, and moving the map each
    time would take it out of the hands of someone who is looking around (#662). */
export function FitPhotos({ photos, footprints }: { photos: MapPhoto[]; footprints: Footprint[] }) {
  const map = useMap()
  const fitted = useRef(false)
  useEffect(() => {
    function fit() {
      // A hidden map has no size to fit them into.
      if (fitted.current || map.getSize().x === 0) return
      const bounds = footprintBounds(footprints, photos)
      if (!bounds.isValid()) return
      map.fitBounds(bounds, free(map))
      fitted.current = true
    }
    fit()
    map.on('resize', fit)
    return () => { map.off('resize', fit) }
  }, [map, photos, footprints])
  return null
}

/** Shapes to look at, not to press. react-leaflet's own GeoJSON does not change with its data. */
export function Shapes({ data, style }: { data: RenderableGeoJSON | RenderableGeoJSON[]; style: PathOptions }) {
  const map = useMap()
  useEffect(() => {
    const layer = geoJSON(data as GeoJSON.GeoJsonObject, { ...style, interactive: false }).addTo(map)
    return () => { layer.remove() }
  }, [map, data, style])
  return null
}

const PANE = 'photos'
const dot = ({ latitude, longitude }: MapPhoto, radius: number, line: string, fill: string) => circleMarker(
  [latitude, longitude], { pane: PANE, radius, weight: radius / 3, color: line, fillColor: fill, fillOpacity: 1 },
)

/** A dot where each photo was taken: white, dark for one that no run uses, and yellow for the chosen one. */
export function Dots({ photos, chosen }: { photos: MapPhoto[]; chosen: MapPhoto | undefined }) {
  const map = useMap()
  useEffect(() => {
    // Above every shape, whichever is switched on last.
    if (!map.getPane(PANE)) map.createPane(PANE).style.zIndex = '450'
    const layer = layerGroup(photos.map((photo) => (
      photo.used ? dot(photo, 6, MARK_LINE, PLAIN_MARK) : dot(photo, 6, PLAIN_MARK, MARK_LINE)
    ))).addTo(map)
    return () => { layer.remove() }
  }, [map, photos])
  useEffect(() => {
    if (!chosen) return
    const mark = dot(chosen, 10, MARK_LINE, MARK).addTo(map)
    map.panInside([chosen.latitude, chosen.longitude], free(map))
    return () => { mark.remove() }
  }, [map, photos, chosen])
  return null
}

/** A press on the map chooses the closest photo, if it is near: a dot is too small to have to hit it. */
export function ChooseOnPress({ photos, metres, onChoose }: {
  photos: MapPhoto[]
  /** How far from a photo its outline reaches, where outlines are shown. */
  metres: number
  onChoose: (id: number) => void
}) {
  const map = useMapEvents({
    click({ latlng, containerPoint }) {
      let pixels = Infinity
      let closest: MapPhoto | undefined
      for (const photo of photos) {
        const away = containerPoint.distanceTo(map.latLngToContainerPoint([photo.latitude, photo.longitude]))
        if (away < pixels) {
          pixels = away
          closest = photo
        }
      }
      if (closest && (pixels < 40 || latlng.distanceTo([closest.latitude, closest.longitude]) < metres)) {
        onChoose(closest.id)
      }
    },
  })
  return null
}
