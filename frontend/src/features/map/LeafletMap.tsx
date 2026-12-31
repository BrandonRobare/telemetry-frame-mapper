import { useMemo } from 'react'
import type { Map as LeafletMap } from 'leaflet'
import { ImageOverlay, MapContainer, TileLayer } from 'react-leaflet'
import 'leaflet/dist/leaflet.css'
import type { Footprint } from '../../types/api'
import { MARK, PLAIN_MARK } from '../../shared/marks'
import { prefersReducedMotion } from '../../shared/motion/reducedMotion'
import { useMapStore } from '../../shared/stores/mapStore'
import { parseRenderableGeoJSON } from '../../shared/utils/geojson'
import type { RenderableGeoJSON } from '../../shared/utils/geojson'
import { basemapOf } from './basemaps'
import { ChooseOnPress, Dots, FitPhotos, FollowCamera, Shapes, TrackSize } from './mapBehaviour'
import type { MapPhoto } from './mapBehaviour'
import type { SlopeBounds } from './hooks/useSlopeOverlay'

const OUTLINE = { color: PLAIN_MARK, weight: 1, fill: false }
const CHOSEN = { color: MARK, weight: 3, fill: false }
const AREA = { color: MARK, weight: 3, fill: false }
const GAPS = { color: MARK, weight: 1, fillOpacity: 0.35 }

interface Props {
  photos: MapPhoto[]
  footprints: Footprint[]
  chosen: MapPhoto | undefined
  onChoose: (id: number) => void
  /** The photos are still coming in: their outlines show it. */
  importing: boolean
  /** The outline of the area whose coverage is shown, and its gaps, as GeoJSON. */
  area: string | null | undefined
  gaps: string | null | undefined
  slope: { imageUrl: string; bounds: SlopeBounds } | undefined
  /** The scene is beside the map: follow its camera. */
  follow: boolean
  onMap: (map: LeafletMap | null) => void
}

const NONE: MapPhoto[] = []
const shapeOf = ({ geom_geojson }: Footprint): RenderableGeoJSON | [] => parseRenderableGeoJSON(geom_geojson) ?? []

/** The map and what is drawn on it. Its buttons are in MapPanels. */
export default function LeafletMapView({
  photos, footprints, chosen, onChoose, importing, area, gaps, slope, follow, onMap,
}: Props) {
  // Per field: the camera beside the map writes to the store on every move (#664).
  const activeLayers = useMapStore((s) => s.activeLayers)
  const basemapId = useMapStore((s) => s.basemapId)
  const slopeOpacity = useMapStore((s) => s.slopeOpacity)
  const animate = !prefersReducedMotion()
  const outlined = activeLayers.footprints || importing

  const outlines = useMemo(() => footprints.flatMap(shapeOf), [footprints])
  const outline = useMemo(
    () => footprints.filter((footprint) => footprint.image_id === chosen?.id).flatMap(shapeOf),
    [footprints, chosen?.id],
  )
  // Half the diagonal of the largest one.
  const metres = footprints.reduce(
    (most, { ground_width_m, ground_height_m }) => Math.max(most, Math.hypot(ground_width_m ?? 0, ground_height_m ?? 0) / 2), 0,
  )
  const areaShape = useMemo(() => parseRenderableGeoJSON(area), [area])
  const gapShape = useMemo(() => parseRenderableGeoJSON(gaps), [gaps])

  return (
    <MapContainer
      ref={onMap}
      center={[39.5, -98.35]}
      zoom={4}
      className="fm-map"
      zoomControl={false}
      attributionControl={false}
      trackResize={false}
      zoomAnimation={animate}
      fadeAnimation={animate}
      markerZoomAnimation={animate}
      inertia={animate}
    >
      <TrackSize />
      {follow && <FollowCamera />}
      <TileLayer url={basemapOf(basemapId).url} />
      {/* Among the tiles, so that lines and dots stay above it. */}
      {activeLayers.slope && slope && (
        <ImageOverlay pane="tilePane" zIndex={2} url={slope.imageUrl} bounds={slope.bounds} opacity={slopeOpacity} />
      )}
      {outlined && <Shapes data={outlines} style={OUTLINE} />}
      {outlined && <Shapes data={outline} style={CHOSEN} />}
      {activeLayers.coverage && gapShape && <Shapes data={gapShape} style={GAPS} />}
      {activeLayers.coverage && areaShape && <Shapes data={areaShape} style={AREA} />}
      <Dots photos={activeLayers.photos ? photos : NONE} chosen={chosen} />
      {(activeLayers.photos || outlined) && (
        <ChooseOnPress photos={photos} metres={outlined ? metres : 0} onChoose={onChoose} />
      )}
      <FitPhotos photos={photos} footprints={footprints} />
    </MapContainer>
  )
}
