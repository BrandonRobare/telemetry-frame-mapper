import { create } from 'zustand'

// ---------------------------------------------------------------------------
// GUI-only prefs — NOT in the backend contract — persisted to localStorage.
// ---------------------------------------------------------------------------

export type SettingsTab =
  | 'overview'
  | 'map'
  | 'route'
  | 'gps-sync'
  | 'review'
  | 'plan'
  | 'export'
  | 'session-log'
  | 'checklist'
  | 'reconstruct'
  | 'jobs'
  | 'storage'
  | 'splat'
  | 'side-by-side'
  | 'compare'
  | 'settings'
  | 'projects'

export type Units = 'feet' | 'meters'
export type CoordFormat = 'decimal' | 'dms'

interface SettingsStore {
  defaultTab: SettingsTab
  lastActiveTab: SettingsTab | null
  units: Units
  coordFormat: CoordFormat
  coordPrecision: number
  reducedMotion: boolean

  setDefaultTab: (tab: SettingsTab) => void
  setLastActiveTab: (tab: SettingsTab) => void
  setUnits: (units: Units) => void
  setCoordFormat: (fmt: CoordFormat) => void
  setCoordPrecision: (n: number) => void
  setReducedMotion: (v: boolean) => void
}

const STORAGE_KEY = 'gui-settings'

interface StoredPrefs {
  defaultTab?: SettingsTab
  lastActiveTab?: SettingsTab | null
  units?: Units
  coordFormat?: CoordFormat
  coordPrecision?: number
  reducedMotion?: boolean
}

function loadPrefs(): StoredPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? (JSON.parse(raw) as StoredPrefs) : {}
  } catch {
    return {}
  }
}

function savePrefs(prefs: StoredPrefs) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // Quota exceeded or private browsing — silently ignore
  }
}

const saved = loadPrefs()

export const useSettingsStore = create<SettingsStore>((set, get) => ({
  defaultTab: saved.defaultTab ?? 'overview',
  lastActiveTab: saved.lastActiveTab ?? null,
  units: saved.units ?? 'feet',
  coordFormat: saved.coordFormat ?? 'decimal',
  coordPrecision: saved.coordPrecision ?? 6,
  reducedMotion: saved.reducedMotion ?? false,

  setDefaultTab: (defaultTab) => {
    set({ defaultTab })
    savePrefs({ ...get(), defaultTab })
  },
  setLastActiveTab: (lastActiveTab) => {
    set({ lastActiveTab })
    savePrefs({ ...get(), lastActiveTab })
  },
  setUnits: (units) => {
    set({ units })
    savePrefs({ ...get(), units })
  },
  setCoordFormat: (coordFormat) => {
    set({ coordFormat })
    savePrefs({ ...get(), coordFormat })
  },
  setCoordPrecision: (coordPrecision) => {
    set({ coordPrecision })
    savePrefs({ ...get(), coordPrecision })
  },
  setReducedMotion: (reducedMotion) => {
    set({ reducedMotion })
    savePrefs({ ...get(), reducedMotion })
  },
}))
