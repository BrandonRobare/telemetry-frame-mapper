// @vitest-environment jsdom
// level: unit; area: frontend-shared
import { afterEach, describe, expect, it } from 'vitest'
import {
  openingScreen, PLACES, SCREENS, screenFromUrl, screenLabel, screensIn, writeScreenToUrl, type ScreenId,
} from './screens'

afterEach(() => window.history.replaceState(null, '', '/'))

const OLD_TABS: [ScreenId, string, string, string | null][] = [
  ['overview', 'overview', 'Overview: Summary', null],
  ['session-log', 'overview', 'Overview: Log', 'session-log'],
  ['review', 'frames', 'Frames: Review', null],
  ['gps-sync', 'frames', 'Frames: GPS Sync', 'gps-sync'],
  ['reconstruct', 'reconstruct', 'Reconstruct', null],
  ['map', 'view', 'View: Map', null],
  ['splat', 'view', 'View: Scene', 'splat'],
  ['export', 'export', 'Export', null],
  ['compare', 'projects', 'Projects: Compare', 'compare'],
  ['plan', 'plan', 'Plan: Mission', null],
  ['checklist', 'plan', 'Plan: Checklist', 'checklist'],
  ['jobs', 'activity', 'Activity', null],
  ['settings', 'settings', 'Settings: Preferences', null],
  ['storage', 'settings', 'Settings: Storage', 'storage'],
]

describe('screen table', () => {
  it('covers the fourteen old tabs plus the session list', () => {
    expect(Object.keys(SCREENS).sort())
      .toEqual([...OLD_TABS.map(([id]) => id), 'projects', 'side-by-side', 'route'].sort())
    expect(Object.keys(PLACES).flatMap((place) => screensIn(place as keyof typeof PLACES))).toHaveLength(16)
  })

  it.each(OLD_TABS)('resolves ?tab=%s and rewrites it', (tab, place, label, panel) => {
    window.history.replaceState(null, '', `/?tab=${tab}&flag=blurry&section=ingest`)
    expect(screenFromUrl()).toBe(tab)
    expect(SCREENS[tab].place).toBe(place)
    expect(screenLabel(tab)).toBe(label)

    writeScreenToUrl(tab)
    const params = new URLSearchParams(window.location.search)
    expect(Object.fromEntries(params)).toEqual({ flag: 'blurry', section: 'ingest', view: place, ...(panel && { panel }) })
    expect(screenFromUrl()).toBe(tab)
  })

  it('ignores an address it does not know', () => {
    for (const query of ['', '?tab=nope', '?view=nope', '?tab=toString', '?view=constructor']) {
      window.history.replaceState(null, '', `/${query}`)
      expect(screenFromUrl()).toBeNull()
    }
    window.history.replaceState(null, '', '/?view=view&panel=checklist')
    expect(screenFromUrl()).toBe('map')
  })
})

it('opens View on the scene when there is one, otherwise on the map', () => {
  expect(screensIn('view')).toEqual(['splat', 'map', 'side-by-side'])
  expect(openingScreen('view', { result: 'scene', source: 'drone' })).toBe('splat')
  for (const result of ['map', 'frames', 'none'] as const) {
    expect(openingScreen('view', { result, source: 'drone' })).toBe('map')
    expect(openingScreen('view', { result, source: 'tesla' })).toBe('splat')
  }
  expect(openingScreen('frames', { result: 'scene', source: 'drone' })).toBe('review')
})

it.each([
  ['?view=view&panel=splat', 'splat'],
  ['?view=view&panel=map', 'map'],
  ['?view=view&panel=side-by-side', 'side-by-side'],
  // Only a Tesla session has it; the address is read before the source is known.
  ['?view=view&panel=route', 'route'],
  // Written before this section had a third panel, when the map was the one left unnamed.
  ['?view=view', 'map'],
])('opens the panel %s names', (query, screen) => {
  window.history.replaceState(null, '', `/${query}`)
  expect(screenFromUrl()).toBe(screen)
})
