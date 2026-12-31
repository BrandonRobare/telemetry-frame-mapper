import { create } from 'zustand'

/** As chosen in Settings. `system` follows the computer. */
export type Theme = 'dark' | 'light' | 'system'
export type BasemapId = string
/** null means no scope has been chosen yet. */
export type ProjectScope = number | 'all' | 'none' | null

export function projectIdForApi(scope: ProjectScope): number | null {
  return typeof scope === 'number' ? scope : null
}

interface ActiveLayers {
  photos: boolean
  footprints: boolean
  coverage: boolean
  slope: boolean
}

interface SyncedViewport {
  lat: number
  lon: number
  zoom: number
  source: 'leaflet' | '3d' | `comparison:${number}`
}

interface MapStore {
  selectedProjectId: ProjectScope
  selectedSessionId: number | null
  activeLayers: ActiveLayers
  theme: Theme
  basemapId: BasemapId
  slopeOpacity: number
  setBasemapId: (id: BasemapId) => void
  setSlopeOpacity: (opacity: number) => void
  setProject: (id: ProjectScope) => void
  setSession: (id: number | null) => void
  toggleLayer: (key: keyof ActiveLayers) => void
  setTheme: (theme: Theme) => void
  requestedTab: string | null
  setRequestedTab: (tab: string | null) => void
  /** Someone wants to search the sessions: Projects puts the focus into its search field. */
  searching: boolean
  targetSessionId: number | null
  setTargetSessionId: (id: number | null) => void
  targetReconstructionId: number | null
  setTargetReconstructionId: (id: number | null) => void
  /** The photo chosen on the map, to be shown in Frames. */
  targetPhotoId: number | null
  setTargetPhotoId: (id: number | null) => void
  /** The Tesla scene chosen to look at; its own numbering, not a reconstruction's. */
  teslaSceneId: number | null
  setTeslaSceneId: (id: number | null) => void
  syncedViewport: SyncedViewport | null
  setSyncedViewport: (vp: SyncedViewport) => void
}

// Every start has always written the theme, so nothing stored means a new install: dark.
export function getSavedTheme(): Theme {
  try {
    const saved = localStorage.getItem('theme')
    return saved === 'light' || saved === 'system' ? saved : 'dark'
  } catch {
    return 'dark'
  }
}

const lightComputer = globalThis.matchMedia?.('(prefers-color-scheme: light)')

// index.html follows the same rule before the first paint.
function applyTheme(theme: Theme) {
  if (typeof document !== 'undefined') {
    const light = theme === 'light' || (theme === 'system' && lightComputer?.matches)
    document.documentElement.dataset.theme = light ? 'light' : 'dark'
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('theme', theme)
    }
  } catch {
    // Ignore storage failures; the in-memory store still reflects the user's choice.
  }
}

const savedTheme = getSavedTheme()
applyTheme(savedTheme)

function getSavedBasemap(): BasemapId {
  try {
    if (typeof localStorage === 'undefined') return 'esri_satellite'
    return localStorage.getItem('basemapId') || 'esri_satellite'
  } catch {
    return 'esri_satellite'
  }
}

function saveBasemap(id: BasemapId) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('basemapId', id)
    }
  } catch {
    // Ignore storage failures; the in-memory store still reflects the user's choice.
  }
}

export const useMapStore = create<MapStore>((set) => ({
  selectedProjectId: null,
  selectedSessionId: null,
  activeLayers: { photos: true, footprints: false, coverage: true, slope: false },
  theme: savedTheme,
  basemapId: getSavedBasemap(),
  setBasemapId: (id) => set(() => {
    saveBasemap(id)
    return { basemapId: id }
  }),
  slopeOpacity: 0.65,
  setSlopeOpacity: (opacity) => set({ slopeOpacity: Math.min(1, Math.max(0, opacity)) }),

  setProject: (id) => set({ selectedProjectId: id }),

  setSession: (id) => set({ selectedSessionId: id }),

  toggleLayer: (key) =>
    set((s) => ({ activeLayers: { ...s.activeLayers, [key]: !s.activeLayers[key] } })),

  setTheme: (theme) => {
    applyTheme(theme)
    set({ theme })
  },

  requestedTab: null,
  setRequestedTab: (tab) => set({ requestedTab: tab }),
  searching: false,
  targetSessionId: null,
  setTargetSessionId: (id) => set({ targetSessionId: id }),
  targetReconstructionId: null,
  setTargetReconstructionId: (id) => set({ targetReconstructionId: id }),
  targetPhotoId: null,
  setTargetPhotoId: (id) => set({ targetPhotoId: id }),
  teslaSceneId: null,
  setTeslaSceneId: (id) => set({ teslaSceneId: id }),
  syncedViewport: null,
  setSyncedViewport: (vp) => set({ syncedViewport: vp }),
}))

lightComputer?.addEventListener('change', () => applyTheme(useMapStore.getState().theme))
