// @vitest-environment jsdom
// level: unit; area: frontend-shared
import { afterEach, describe, expect, it } from 'vitest'
import {
  openingScreen, PLACES, SCREENS, nextStepOn, screenFromUrl, screensIn, writeScreenToUrl, type ScreenId,
} from './screens'

afterEach(() => window.history.replaceState(null, '', '/'))

const OLD_TABS: [ScreenId, string, string | null][] = [
  ['overview', 'overview', null],
  ['session-log', 'overview', 'session-log'],
  ['review', 'frames', null],
  ['gps-sync', 'frames', 'gps-sync'],
  ['reconstruct', 'reconstruct', null],
  ['map', 'view', null],
  ['splat', 'view', 'splat'],
  ['export', 'export', null],
  ['compare', 'projects', 'compare'],
  ['plan', 'plan', null],
  ['checklist', 'plan', 'checklist'],
  ['jobs', 'activity', null],
  ['settings', 'settings', null],
  ['storage', 'settings', 'storage'],
]

describe('screen table', () => {
  it('covers the fourteen old tabs plus the session list', () => {
    expect(Object.keys(SCREENS).sort())
      .toEqual([...OLD_TABS.map(([id]) => id), 'projects', 'side-by-side', 'route'].sort())
    expect(Object.keys(PLACES).flatMap((place) => screensIn(place as keyof typeof PLACES))).toHaveLength(16)
  })

  it.each(OLD_TABS)('resolves ?tab=%s and rewrites it', (tab, place, panel) => {
    window.history.replaceState(null, '', `/?tab=${tab}&flag=blurry&section=ingest`)
    expect(screenFromUrl()).toBe(tab)
    expect(SCREENS[tab].place).toBe(place)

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

describe('the next step', () => {
  const step = (tab: string, label = 'Do it') => ({ state: 'active' as const, source: 'drone' as const, result: 'map' as const, nextAction: { label, tab } })
  const finished = { ...step('splat', 'Open the scene'), result: 'scene' as const }

  it('is offered everywhere but on the screen it leads to', () => {
    expect(nextStepOn('overview', step('reconstruct', 'Watch progress'))).toEqual({ label: 'Watch progress', short: 'Progress', tab: 'reconstruct' })
    expect(nextStepOn('reconstruct', step('reconstruct'))).toBeNull()
    expect(nextStepOn('gps-sync', step('review'))?.tab).toBe('review')
    expect(nextStepOn('overview', { ...step('reconstruct'), state: 'unknown' })).toBeNull()
  })

  it.each(['splat', 'map', 'side-by-side'] as const)('goes on to the export from %s once there is a scene', (screen) => {
    expect(nextStepOn(screen, finished)).toEqual({ label: 'Export results', short: 'Export results', tab: 'export' })
  })

  it('leads to the scene from every other place, Export included', () => {
    for (const screen of ['overview', 'review', 'reconstruct', 'export', 'jobs', 'projects'] as const) {
      expect(nextStepOn(screen, finished)).toEqual({ label: 'Open the scene', short: 'Open scene', tab: 'splat' })
    }
  })

  it('stays empty on View of a drive, which cannot be exported yet', () => {
    for (const screen of ['splat', 'route'] as const) expect(nextStepOn(screen, { ...finished, source: 'tesla' })).toBeNull()
  })
})
