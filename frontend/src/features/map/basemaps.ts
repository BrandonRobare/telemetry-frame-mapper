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

export const basemapOf = (id: string) => BASEMAPS[id as keyof typeof BASEMAPS] ?? BASEMAPS.esri_satellite
