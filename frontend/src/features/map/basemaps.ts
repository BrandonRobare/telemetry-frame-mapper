import { useMapStore } from '../../shared/stores/mapStore'
import { useSettings } from '../settings/api'

/** The pictures under a map, and who made them, which has to stand on the map. */
export const BASEMAPS = {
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

/** The picture under the map: as chosen on it, else as chosen in the settings. */
export function useBasemap() {
  const chosen = useMapStore((s) => s.basemapId)
  const { data: settings } = useSettings()
  const id = chosen ?? settings?.general.default_basemap ?? ''
  const known = id in BASEMAPS ? (id as keyof typeof BASEMAPS) : 'esri_satellite'
  return { id: known, ...BASEMAPS[known] }
}
