import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { MapContainer, TileLayer, GeoJSON, ImageOverlay, ZoomControl, useMap } from 'react-leaflet'
import type { LatLngBoundsExpression, Layer } from 'leaflet'
import 'leaflet/dist/leaflet.css'
import type { Footprint, CoverageResult } from '../../types/api'
import { useMapStore } from '../../shared/stores/mapStore'
import { isRenderableGeoJSON, parseRenderableGeoJSON } from '../../shared/utils/geojson'
import { prefersReducedMotion } from '../../shared/motion/reducedMotion'
import { FollowCamera, ShowSelected, TrackSize } from './mapBehaviour'

const BASEMAPS = {
  esri_satellite: {
    label: 'Esri Satellite',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: '© Esri',
  },
  osm: {
    label: 'OpenStreetMap',
    url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '© OpenStreetMap contributors',
  },
  offline_mbtiles: {
    label: 'Offline tiles',
    url: '/tiles/{z}/{x}/{y}.png',
    attribution: 'Local offline tiles',
  },
} as const

// Leaflet sets these as SVG presentation attributes, so they must be literal
// hex (CSS vars don't resolve there). Kept in sync with the warm-light tokens:
// --accent (terracotta) and --sage.
const FOOTPRINT_COLOR = '#B87C4C'
const COVERAGE_COLOR = '#A8BBA3'

interface Props {
  footprints: Footprint[]
  coverage: CoverageResult | null
  isLoading: boolean
  error: Error | null
  slopeOverlay: { imageUrl: string; bounds: [[number, number], [number, number]] } | null
  selected?: number | null
  onSelect?: (id: number) => void
  /** The scene is beside the map: follow its camera. */
  follow?: boolean
}

function FitBounds({ footprints, sessionId }: { footprints: Footprint[]; sessionId: number | null }) {
  const map = useMap()
  // Fit once per session, not once per array identity: a live import appends a
  // new footprints array roughly every 1.5s, and re-fitting on each of those
  // snapped the view back while the operator was panning or zooming (#662).
  // `undefined` means "nothing fitted yet" — distinct from a null session.
  const fittedSessionId = useRef<number | null | undefined>(undefined)

  useEffect(() => {
    if (fittedSessionId.current === sessionId || footprints.length === 0) return
    const coords: number[][] = []
    footprints.forEach((fp) => {
      try {
        const geom: unknown = JSON.parse(fp.geom_geojson ?? 'null')
        if (isRenderableGeoJSON(geom) && geom.coordinates) {
          const flat = (geom.coordinates as number[][][]).flat(2)
          for (let i = 0; i < flat.length; i += 2) {
            const lon = flat[i]
            const lat = flat[i + 1]
            if (lon !== undefined && lat !== undefined) coords.push([lat, lon])
          }
        }
      } catch {
        // skip malformed footprints
      }
    })
    if (coords.length > 0) {
      map.fitBounds(coords as LatLngBoundsExpression, { padding: [20, 20], animate: !prefersReducedMotion() })
      fittedSessionId.current = sessionId
    }
  }, [footprints, map, sessionId])

  return null
}

export default function LeafletMapView({
  footprints, coverage, isLoading, error, slopeOverlay, selected = null, onSelect, follow = false,
}: Props) {
  // Not the whole store: the camera beside the map writes to it on every move (#664).
  const { activeLayers, basemapId, setBasemapId, slopeOpacity, selectedSessionId } = useMapStore(useShallow((s) => ({
    activeLayers: s.activeLayers, basemapId: s.basemapId, setBasemapId: s.setBasemapId,
    slopeOpacity: s.slopeOpacity, selectedSessionId: s.selectedSessionId,
  })))
  // The layers keep the handler they were made with, so it reads the current one from here.
  const selectBeside = useRef<((id: number) => void) | undefined>(undefined)
  useLayoutEffect(() => { selectBeside.current = follow ? onSelect : undefined }, [follow, onSelect])
  const chosen = footprints.find((fp) => fp.id === selected)
  const animate = !prefersReducedMotion()
  const basemap = BASEMAPS[basemapId as keyof typeof BASEMAPS] ?? BASEMAPS.esri_satellite

  const gapGeoJSON = useMemo(() => {
    return parseRenderableGeoJSON(coverage?.gap_geojson)
  }, [coverage])

  if (error) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <div
          className="px-4 py-3 text-sm"
          style={{
            background: 'var(--danger-soft)',
            border: '1px solid var(--danger-accent)',
            borderRadius: 'var(--radius-md)',
            color: 'var(--danger)',
          }}
        >
          Couldn't load the map. Check that the backend is running, then reload.
        </div>
      </div>
    )
  }

  function onEachFootprint(feature: { properties?: { id?: number } | null }, layer: Layer) {
    layer.on('click', () => {
      // Side by side the scene is already there, so the panel stays.
      if (selectBeside.current) {
        if (feature.properties?.id != null) selectBeside.current(feature.properties.id)
        return
      }
      const { selectedSessionId, setTargetSessionId, setRequestedTab } = useMapStore.getState()
      if (selectedSessionId == null) return
      setTargetSessionId(selectedSessionId)
      setRequestedTab('splat')
    })
  }

  const footprintGeoJSON = footprints.length > 0
    ? {
        type: 'FeatureCollection' as const,
        features: footprints.reduce<
          { type: 'Feature'; geometry: unknown; properties: { id: number } }[]
        >((acc, fp) => {
          if (!fp.geom_geojson) return acc
          try {
            const geometry: unknown = JSON.parse(fp.geom_geojson ?? 'null')
            if (!isRenderableGeoJSON(geometry)) return acc
            acc.push({
              type: 'Feature',
              geometry,
              properties: { id: fp.id },
            })
          } catch {
            // skip malformed footprints
          }
          return acc
        }, []),
      }
    : null

  return (
    <div className="relative w-full h-full">
      <label
        className="absolute z-[1000] flex items-center gap-2 text-xs"
        style={{
          top: 12,
          right: 12,
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius-sm)',
          padding: '6px 8px',
          color: 'var(--text)',
        }}
      >
        Basemap
        <select
          value={basemapId}
          onChange={(event) => setBasemapId(event.target.value)}
          style={{
            background: 'var(--bg)',
            color: 'var(--text)',
            border: '1px solid var(--border)',
          }}
        >
          {Object.entries(BASEMAPS).map(([id, provider]) => (
            <option key={id} value={id}>{provider.label}</option>
          ))}
        </select>
      </label>

      {basemapId === 'offline_mbtiles' && (
        <div
          className="absolute z-20 text-xs"
          style={{
            top: 54,
            right: 12,
            background: 'var(--surface)',
            border: '1px solid var(--accent)',
            borderRadius: 'var(--radius-sm)',
            padding: '6px 8px',
            color: 'var(--text-muted)',
          }}
        >
          Offline mode expects local tiles at /tiles/{'{z}'}/{'{x}'}/{'{y}'}.png.
        </div>
      )}

      {isLoading && (
        <div
          className="absolute inset-0 z-10 flex items-center justify-center"
          style={{ background: 'var(--bg)', opacity: 0.7 }}
        >
          <span style={{ color: 'var(--text-muted)' }}>Loading map data…</span>
        </div>
      )}

      <MapContainer
        center={[39.5, -98.35]}
        zoom={4}
        style={{ height: '100%', width: '100%' }}
        zoomControl={false}
        trackResize={false}
        zoomAnimation={animate}
        fadeAnimation={animate}
        markerZoomAnimation={animate}
        inertia={animate}
      >
        <TrackSize />
        {follow && <FollowCamera />}
        {chosen && <ShowSelected footprint={chosen} />}
        {/* The layer controls cover the default corner. */}
        <ZoomControl position="bottomright" />
        <TileLayer
          url={basemap.url}
          attribution={basemap.attribution}
        />

        {activeLayers.footprints && footprintGeoJSON && (
          <GeoJSON
            key={JSON.stringify(footprintGeoJSON).length}
            data={footprintGeoJSON}
            style={(feature) => {
              const picked = selected !== null && feature?.properties?.id === selected
              return {
                color: FOOTPRINT_COLOR,
                fillColor: FOOTPRINT_COLOR,
                fillOpacity: picked ? 0.4 : 0.13,
                weight: picked ? 4 : 1.5,
              }
            }}
            onEachFeature={onEachFootprint}
          />
        )}

        {activeLayers.coverage && gapGeoJSON && (
          <GeoJSON
            key={`cov-${coverage?.id}`}
            data={gapGeoJSON as GeoJSON.GeoJsonObject}
            style={{
              color: COVERAGE_COLOR,
              fillColor: COVERAGE_COLOR,
              fillOpacity: 0.12,
              weight: 1.5,
            }}
          />
        )}

        {activeLayers.slope && slopeOverlay && (
          <ImageOverlay url={slopeOverlay.imageUrl} bounds={slopeOverlay.bounds} opacity={slopeOpacity} />
        )}

        <FitBounds footprints={activeLayers.footprints ? footprints : []} sessionId={selectedSessionId} />
      </MapContainer>
    </div>
  )
}
