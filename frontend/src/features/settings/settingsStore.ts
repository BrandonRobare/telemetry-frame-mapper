import { create } from 'zustand'
import type { ScreenId } from '../../shared/navigation/screens'

// ---------------------------------------------------------------------------
// GUI-only prefs — NOT in the backend contract — persisted to localStorage.
// ---------------------------------------------------------------------------

export type Units = 'feet' | 'meters'
export type CoordFormat = 'decimal' | 'dms'

interface SettingsStore {
  /** null: the screen that was used last. */
  firstScreen: ScreenId | null
  lastActiveTab: ScreenId | null
  units: Units
  coordFormat: CoordFormat
  coordPrecision: number
  reducedMotion: boolean

  setFirstScreen: (screen: ScreenId | null) => void
  setLastActiveTab: (tab: ScreenId) => void
  setUnits: (units: Units) => void
  setCoordFormat: (fmt: CoordFormat) => void
  setCoordPrecision: (n: number) => void
  setReducedMotion: (v: boolean) => void
}

const STORAGE_KEY = 'gui-settings'

interface StoredPrefs {
  firstScreen?: ScreenId | null
  lastActiveTab?: ScreenId | null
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
  firstScreen: saved.firstScreen ?? null,
  lastActiveTab: saved.lastActiveTab ?? null,
  units: saved.units ?? 'feet',
  coordFormat: saved.coordFormat ?? 'decimal',
  coordPrecision: saved.coordPrecision ?? 6,
  reducedMotion: saved.reducedMotion ?? false,

  setFirstScreen: (firstScreen) => {
    set({ firstScreen })
    savePrefs({ ...get(), firstScreen })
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
