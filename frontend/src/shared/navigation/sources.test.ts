// level: unit; area: frontend-shared
import { expect, it } from 'vitest'
import { availableScreen, placeLabel, screensIn, SCREENS, type ScreenId } from './screens'
import { sessionSource } from '../pipeline/source'
import { deriveSessionState, STAGES_BY_SOURCE } from '../pipeline/stages'

const all = Object.keys(SCREENS) as ScreenId[]

it('gives a drone session every screen', () => {
  for (const id of all) expect(availableScreen(id, 'drone')).toBe(id === 'route' ? 'splat' : id)
  expect(screensIn('frames', 'drone')).toEqual(['review', 'gps-sync'])
  expect(screensIn('view', 'drone')).toEqual(['splat', 'map', 'side-by-side'])
  expect(placeLabel('frames', 'drone')).toBe('Frames')
})

it('leaves GPS Sync and Map out for Tesla and calls frames clips', () => {
  expect(screensIn('frames', 'tesla')).toEqual(['review'])
  expect(screensIn('view', 'tesla')).toEqual(['splat', 'route'])
  expect(screensIn('plan', 'tesla')).toEqual(['plan', 'checklist'])
  expect(placeLabel('frames', 'tesla')).toBe('Clips')
  expect(all.filter((id) => availableScreen(id, 'tesla') !== id)).toEqual(['gps-sync', 'map', 'side-by-side'])
  expect(availableScreen('gps-sync', 'tesla')).toBe('review')
  expect(availableScreen('map', 'tesla')).toBe('splat')
  expect(availableScreen('side-by-side', 'tesla')).toBe('splat')
})

it('calls every real session a drone session', () => {
  for (const session of [null, undefined, { id: 1 }]) expect(sessionSource(session as never)).toBe('drone')
})

it('gives Tesla no stage that leads to a screen it does not have, and no map result', () => {
  const stages = STAGES_BY_SOURCE.tesla
  expect(stages.map((s) => s.key)).toEqual(STAGES_BY_SOURCE.drone.map((s) => s.key))
  for (const stage of stages) {
    expect(availableScreen(stage.tab as ScreenId, 'tesla')).toBe(stage.tab)
    expect(stage.description).not.toMatch(/DJI|flight|GPS|ortho|footprint|coverage/i)
  }
  const status = deriveSessionState({
    source: 'tesla', session: { photo_count: 3, usable_count: 3 }, jobs: [],
    coverage: { coverage_pct: 80 } as never, inspection: 'complete',
  })
  expect(status.result).toBe('frames')
})
