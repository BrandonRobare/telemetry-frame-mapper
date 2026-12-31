/* The one table behind navigation: which place or session section holds each screen.
   The ids of the old tabs stay as screen ids, so `requestedTab`, `nextAction.tab` and
   the values saved in people's browsers keep working. */
import { getUrlParam, setUrlParam } from '../hooks/useUrlState'
import { shortStep, type BestResult, type CaptureSource, type SessionStatus } from '../pipeline/stages'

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

/* Order matters: a place opens on its first screen. */
export const SCREENS = {
  overview: { place: 'overview', label: 'Overview' },
  'session-log': { place: 'overview', label: 'Log' },
  review: { place: 'frames', label: 'Frames' },
  'gps-sync': { place: 'frames', label: 'GPS Sync' },
  reconstruct: { place: 'reconstruct', label: 'Reconstruct' },
  splat: { place: 'view', label: 'Scene' },
  map: { place: 'view', label: 'Map' },
  'side-by-side': { place: 'view', label: 'Side by side' },
  route: { place: 'view', label: 'Route' },
  export: { place: 'export', label: 'Export' },
  projects: { place: 'projects', label: 'Projects' },
  compare: { place: 'projects', label: 'Compare' },
  plan: { place: 'plan', label: 'Plan' },
  checklist: { place: 'plan', label: 'Checklist' },
  jobs: { place: 'activity', label: 'Activity' },
  settings: { place: 'settings', label: 'Settings' },
  storage: { place: 'settings', label: 'Storage' },
} as const satisfies Record<string, { place: Place; label: string }>

export type ScreenId = keyof typeof SCREENS

/* What each source calls itself, which screens it has no use for, and which places
   it names differently. */
export const SOURCES: Record<CaptureSource, { badge: string; without: ScreenId[]; labels: Partial<Record<Place, string>> }> = {
  drone: { badge: 'Drone', without: ['route'], labels: {} },
  tesla: { badge: 'Tesla Dashcam', without: ['gps-sync', 'map', 'side-by-side'], labels: { frames: 'Clips' } },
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

/** The screen a session section opens on. View opens on the scene only where there is one. */
export function openingScreen(
  place: Place, { result, source }: { result: BestResult; source: CaptureSource },
): ScreenId {
  const screens = screensIn(place, source)
  return place === 'view' && result !== 'scene' && screens.includes('map') ? 'map' : screens[0]!
}

/* The screen a place's address means when it names no panel. View's is the map, which
   is what such an address meant before the scene came first. */
function unnamedScreen(place: Place): ScreenId {
  return place === 'view' ? 'map' : screensIn(place)[0]!
}

/** The strong button of the bar on this screen, or null where it would lead nowhere new. */
export function nextStepOn(
  screen: ScreenId, { state, source, result, nextAction }: Pick<SessionStatus, 'state' | 'result' | 'nextAction'> & { source: CaptureSource },
): { label: string; short: string; tab: ScreenId } | null {
  if (state === 'unknown') return null
  let { label, tab } = nextAction
  if (SCREENS[screen].place === 'view' && result === 'scene' && tab === 'splat') {
    // A drive cannot be exported yet.
    if (source === 'tesla') return null
    label = 'Export results'
    tab = 'export'
  }
  return tab === screen ? null : { label, short: shortStep(label), tab: tab as ScreenId }
}

/** The screen the address names: `view` and `panel`, or an old `tab` link. */
export function screenFromUrl(): ScreenId | null {
  const view = getUrlParam('view')
  if (view !== null && Object.hasOwn(PLACES, view)) {
    // Any source's panel: the address is read before the session's source is known.
    const panel = getUrlParam('panel')
    return isScreenId(panel) && SCREENS[panel].place === view ? panel : unnamedScreen(view as Place)
  }
  const tab = getUrlParam('tab')
  return isScreenId(tab) ? tab : null
}

export function writeScreenToUrl(id: ScreenId): void {
  const { place } = SCREENS[id]
  setUrlParam('tab', null)
  setUrlParam('view', place)
  setUrlParam('panel', unnamedScreen(place) === id ? null : id)
}
