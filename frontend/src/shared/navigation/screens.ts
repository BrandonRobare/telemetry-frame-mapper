/* The one table behind navigation: which place or session section holds each screen.
   The ids of the old tabs stay as screen ids, so `requestedTab`, `nextAction.tab` and
   the values saved in people's browsers keep working. */
import { getUrlParam, setUrlParam } from '../hooks/useUrlState'
import type { CaptureSource } from '../pipeline/stages'

/** `session: true` places are sections of the selected session; the rest are main places. */
export const PLACES = {
  overview: { label: 'Overview', session: true },
  frames: { label: 'Frames', session: true },
  reconstruct: { label: 'Reconstruct', session: true },
  view: { label: 'View', session: true },
  export: { label: 'Export', session: true },
  projects: { label: 'Projects', session: false },
  plan: { label: 'Plan', session: false },
  activity: { label: 'Activity', session: false },
  settings: { label: 'Settings', session: false },
} as const

export type Place = keyof typeof PLACES

/* Order matters: a place opens its first screen, and lists them in this order.
   `label` names a screen only where its place holds two. */
export const SCREENS = {
  overview: { place: 'overview', label: 'Summary' },
  'session-log': { place: 'overview', label: 'Log' },
  review: { place: 'frames', label: 'Review' },
  'gps-sync': { place: 'frames', label: 'GPS Sync' },
  reconstruct: { place: 'reconstruct', label: 'Reconstruct' },
  map: { place: 'view', label: 'Map' },
  splat: { place: 'view', label: '3D' },
  export: { place: 'export', label: 'Export' },
  projects: { place: 'projects', label: 'Sessions' },
  compare: { place: 'projects', label: 'Compare' },
  plan: { place: 'plan', label: 'Mission' },
  checklist: { place: 'plan', label: 'Checklist' },
  jobs: { place: 'activity', label: 'Activity' },
  settings: { place: 'settings', label: 'Preferences' },
  storage: { place: 'settings', label: 'Storage' },
} as const satisfies Record<string, { place: Place; label: string }>

export type ScreenId = keyof typeof SCREENS

/* What each source calls itself, which screens it has no use for, and which places
   it names differently. */
export const SOURCES: Record<CaptureSource, { badge: string; without: ScreenId[]; labels: Partial<Record<Place, string>> }> = {
  drone: { badge: 'Drone', without: [], labels: {} },
  tesla: { badge: 'Tesla Dashcam', without: ['gps-sync', 'map'], labels: { frames: 'Clips' } },
}

export function isScreenId(value: unknown): value is ScreenId {
  return typeof value === 'string' && Object.hasOwn(SCREENS, value)
}

export function screensIn(place: Place, source: CaptureSource = 'drone'): ScreenId[] {
  return (Object.keys(SCREENS) as ScreenId[]).filter(
    (id) => SCREENS[id].place === place && !SOURCES[source].without.includes(id),
  )
}

export function placeLabel(place: Place, source: CaptureSource = 'drone'): string {
  return SOURCES[source].labels[place] ?? PLACES[place].label
}

/** The screen itself, else the first one its place has for this source, else Overview. */
export function availableScreen(screen: ScreenId, source: CaptureSource): ScreenId {
  if (!SOURCES[source].without.includes(screen)) return screen
  return screensIn(SCREENS[screen].place, source)[0] ?? 'overview'
}

export function screenLabel(id: ScreenId): string {
  const { place, label } = SCREENS[id]
  return screensIn(place).length > 1 ? `${PLACES[place].label}: ${label}` : PLACES[place].label
}

/** The screen the address names: `view` and `panel`, or an old `tab` link. */
export function screenFromUrl(): ScreenId | null {
  const view = getUrlParam('view')
  if (view !== null && Object.hasOwn(PLACES, view)) {
    const screens = screensIn(view as Place)
    return screens.find((id) => id === getUrlParam('panel')) ?? screens[0]!
  }
  const tab = getUrlParam('tab')
  return isScreenId(tab) ? tab : null
}

export function writeScreenToUrl(id: ScreenId): void {
  const { place } = SCREENS[id]
  setUrlParam('tab', null)
  setUrlParam('view', place)
  setUrlParam('panel', screensIn(place)[0] === id ? null : id)
}
