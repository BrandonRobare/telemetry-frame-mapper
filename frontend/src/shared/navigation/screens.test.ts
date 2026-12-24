// @vitest-environment jsdom
// level: unit; area: frontend-shared
import { afterEach, describe, expect, it } from 'vitest'
import { PLACES, SCREENS, screenFromUrl, screenLabel, screensIn, writeScreenToUrl, type ScreenId } from './screens'

afterEach(() => window.history.replaceState(null, '', '/'))

const OLD_TABS: [ScreenId, string, string, string | null][] = [
  ['overview', 'overview', 'Overview: Summary', null],
  ['session-log', 'overview', 'Overview: Log', 'session-log'],
  ['review', 'frames', 'Frames: Review', null],
  ['gps-sync', 'frames', 'Frames: GPS Sync', 'gps-sync'],
  ['reconstruct', 'reconstruct', 'Reconstruct', null],
  ['map', 'view', 'View: Map', null],
  ['splat', 'view', 'View: 3D', 'splat'],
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
    expect(Object.keys(SCREENS).sort()).toEqual([...OLD_TABS.map(([id]) => id), 'projects'].sort())
    expect(Object.keys(PLACES).flatMap((place) => screensIn(place as keyof typeof PLACES))).toHaveLength(15)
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
