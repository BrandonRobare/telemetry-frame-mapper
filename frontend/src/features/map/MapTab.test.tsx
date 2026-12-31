// level: component; area: coverage-planning
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import MapTab from './MapTab'
import { ToastStack } from '../../shared/components/ToastStack'
import { useToast } from '../../shared/hooks/useToast'
import { MARK, MARK_LINE, PLAIN_MARK } from '../../shared/marks'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { settingsFixture } from '../../test/settings'

const LAYERS = useMapStore.getState().activeLayers
const reset = () => useMapStore.setState({
  selectedSessionId: null, requestedTab: null, targetSessionId: null, targetPhotoId: null,
  activeLayers: LAYERS, basemapId: null,
})

beforeEach(() => {
  // Leaflet runs for real, on a map of this size.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1000)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(700)
  document.documentElement.dataset.reducedMotion = 'true'
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useToast.setState({ toasts: [] })
  reset()
})

/** Four of them stand in a row, 90 m apart. */
const photo = (id: number, over: object = {}) => ({
  id, filename: `DJI_000${id}.JPG`, thumb_path: 't.jpg', timestamp: `2026-10-14T10:00:0${id}`,
  latitude: 36, longitude: -81 + id * 0.001, altitude_m: 80 + id, altitude_is_msl: false,
  sharpness_score: 700 + id, flag: 'good', usable: true, ...over,
})
const PHOTOS = [1, 2, 3, 4].map((id) => photo(id))
const outline = (id: number) => {
  const x = -81 + id * 0.001
  return {
    id: id + 100, image_id: id, ground_width_m: 160, ground_height_m: 120,
    geom_geojson: JSON.stringify({
      type: 'Polygon', coordinates: [[[x, 36], [x + 0.0005, 36], [x, 36.0005], [x, 36]]],
    }),
  }
}
const AREAS = [
  { id: 7, name: 'North field', geom_geojson: outline(1).geom_geojson },
  { id: 8, name: 'South field', geom_geojson: outline(2).geom_geojson },
]
const RESULT = { id: 3, target_area_id: 7, session_ids: '4', covered_area_m2: 1, coverage_pct: 99.8, gap_geojson: outline(3).geom_geojson, overlap_geojson: null }

interface Api {
  photos?: unknown; photosStatus?: number; footprints?: unknown[]; footprintsStatus?: number
  progress?: object; ticks?: number[]; ticksStatus?: number; jobs?: unknown[]; jobsStatus?: number
  picture?: string; coverage?: unknown; coverageStatus?: number; areas?: unknown; check?: () => Response
}

function show({
  photos = PHOTOS, photosStatus, footprints = [1, 2, 3, 4].map(outline), footprintsStatus,
  progress = { status: 'unknown', processed: 0, total: 0 },
  ticks = [], ticksStatus, jobs = [], picture = 'esri_satellite', jobsStatus, coverage = null, coverageStatus, areas = AREAS, check = () => jsonResponse(RESULT),
}: Api = {}) {
  const asked = mockApi((url) => {
    if (url === '/sessions/4') return jsonResponse({ id: 4, name: 'Field', source: 'drone', photo_count: 4, usable_count: 4 })
    if (url === '/sessions/4/progress') return jsonResponse(progress)
    if (url === '/settings') return jsonResponse({ ...settingsFixture, general: { ...settingsFixture.general, default_basemap: picture } })
    if (url.startsWith('/footprints?')) return jsonResponse(footprints, footprintsStatus)
    if (url.startsWith('/images?')) return photos === 'pending' ? new Promise<Response>(() => {}) : jsonResponse(photos, photosStatus)
    if (url.startsWith('/reconstruction/frame-selection/')) return jsonResponse({ image_ids: ticks }, ticksStatus)
    if (url.startsWith('/coverage/results?')) return jsonResponse(coverage, coverageStatus)
    if (url.startsWith('/coverage/run?')) return check()
    if (url === '/target-areas/') return jsonResponse(areas)
    if (url.startsWith('/jobs/')) return jsonResponse(jobs, jobsStatus)
    return jsonResponse(null)
  })
  useMapStore.setState({ selectedSessionId: 4 })
  renderWithQuery(<><MapTab /><ToastStack /></>)
  return asked
}

const card = () => within(screen.getByRole('region', { name: 'Photo' }))
const press = (name: string | RegExp) => userEvent.click(screen.getByRole('button', { name }))
const marks = () => [...document.querySelectorAll('.leaflet-photos-pane path')]
const shapes = () => [...document.querySelectorAll('.leaflet-overlay-pane path')]
const look = (path: Element) => [path.getAttribute('fill'), path.getAttribute('stroke')]
/** Presses the map this many pixels below a photo. */
function pressBelow(mark: Element, away: number) {
  const [x, y, radius] = mark.getAttribute('d')!.match(/-?\d+/g)!.map(Number) as [number, number, number]
  fireEvent.click(document.querySelector('.leaflet-container')!, { clientX: x + radius, clientY: y + away })
}

it('offers the import when no session is open', async () => {
  const onImport = vi.fn()
  renderWithQuery(<MapTab onImport={onImport} />)
  const empty = await screen.findByRole('button', { name: 'Import a capture' })
  expect(empty.getAttribute('data-variant')).toBe('ghost') // The bar has the strong one.
  await userEvent.click(empty)
  expect(onImport).toHaveBeenCalledTimes(1)
})

describe('photos on the map', () => {
  it('are dots, dark where no run uses the photo', async () => {
    show({ photos: [photo(1), photo(2, { usable: false, flag: 'blurry' }), photo(3), photo(4, { latitude: null })], ticks: [1, 2] })
    await waitFor(() => expect(marks()).toHaveLength(3))
    await waitFor(() => expect(marks().map(look)).toEqual([
      [PLAIN_MARK, MARK_LINE], [MARK_LINE, PLAIN_MARK], [MARK_LINE, PLAIN_MARK],
    ]))
    expect(screen.getByRole('button', { name: '3 photos' }).getAttribute('aria-pressed')).toBe('true')
    expect(card().getByText(/1 photo without a location is not on the map/)).toBeTruthy()
  })

  it('are chosen by a press close to one, which stays on the map', async () => {
    show()
    await waitFor(() => expect(marks()).toHaveLength(4))
    pressBelow(marks()[1]!, 60)
    expect(card().getByRole('heading', { name: 'Choose a photo' })).toBeTruthy()

    pressBelow(marks()[1]!, 30)
    expect(card().getByRole('heading', { name: '0002' })).toBeTruthy()
    expect(card().getByRole('img', { name: 'Photo 0002' }).getAttribute('src')).toBe('/images/2/thumb')
    expect(card().getAllByRole('definition').map((value) => value.textContent)).toEqual(['82 m', '702', 'Used'])
    expect(marks()).toHaveLength(5)
    expect(look(marks()[4]!)).toEqual([MARK, MARK_LINE])
    expect(useMapStore.getState()).toMatchObject({ requestedTab: null, targetSessionId: null })

    await press('Clear the choice')
    expect(card().getByRole('heading', { name: 'Choose a photo' })).toBeTruthy()
    expect(marks()).toHaveLength(4)
  })

  it('can all be reached with the arrows, in the order they were taken', async () => {
    show({ photos: [photo(1, { timestamp: '2026-10-14T10:00:09', altitude_is_msl: true }), photo(2, { usable: false, flag: 'dark' }), photo(3)] })
    const next = await screen.findByRole('button', { name: 'Next photo' })
    const seen: string[] = []
    for (let i = 0; i < 4; i++) {
      next.focus()
      await userEvent.keyboard('{Enter}')
      seen.push(card().getByRole('status').textContent)
    }
    expect(seen).toEqual([
      'Photo 0002, 1 of 3: Dark, skipped', 'Photo 0003, 2 of 3: Used', 'Photo 0001, 3 of 3: Used', 'Photo 0001, 3 of 3: Used',
    ])
    expect(next.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(next)
    expect(card().getAllByRole('term')[0]!.textContent).toBe('Above sea level')
    await press('Previous photo')
    expect(card().getByRole('heading', { name: '0003' })).toBeTruthy()
  })

  it('are not said to be used when nobody knows', async () => {
    show({ ticksStatus: 404 })
    expect(await screen.findByText(/Could not load the photos/)).toBeTruthy()
    expect(marks()).toHaveLength(0)
  })

  it('open in Frames', async () => {
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Previous photo' }))
    await press('Open in Frames')
    expect(useMapStore.getState()).toMatchObject({ requestedTab: 'review', targetPhotoId: 1 })
  })
})

describe('the layers', () => {
  it('show the outlines, where a press inside one chooses its photo', async () => {
    show()
    await waitFor(() => expect(marks()).toHaveLength(4))
    await press('Coverage')
    expect(shapes()).toHaveLength(0)
    await press('Footprints')
    // Leaflet draws one path for each.
    expect(shapes().map((path) => path.getAttribute('stroke'))).toEqual(Array(4).fill(PLAIN_MARK))
    pressBelow(marks()[3]!, 400)
    expect(card().getByRole('heading', { name: 'Choose a photo' })).toBeTruthy()
    pressBelow(marks()[3]!, 60)
    expect(card().getByRole('heading', { name: '0004' })).toBeTruthy()
    expect(shapes()).toHaveLength(5)
    expect(shapes()[4]!.getAttribute('stroke')).toBe(MARK)

    // Without the dots the chosen one is still marked.
    await press('4 photos')
    expect(marks().map(look)).toEqual([[MARK, MARK_LINE]])
  })

  it('say which photos have no outline', async () => {
    show({ footprints: [outline(1)] })
    await userEvent.click(await screen.findByRole('button', { name: 'Footprints' }))
    expect(screen.getByText(/3 photos have no footprint. It needs the height above take-off/)).toBeTruthy()
  })

  it('say that the outlines or the coverage could not be read, and keep the photos', async () => {
    show({ footprintsStatus: 404, coverageStatus: 404 })
    await waitFor(() => expect(marks()).toHaveLength(4))
    expect(await screen.findByText(/Could not load the coverage/)).toBeTruthy()
    await press('Footprints')
    expect(screen.getByText(/Could not load the footprints/)).toBeTruthy()
  })

  it('say that the runs with the slope could not be read', async () => {
    show({ jobsStatus: 404 })
    await userEvent.click(await screen.findByRole('button', { name: 'Slope' }))
    expect(await screen.findByText(/Could not load the slope/)).toBeTruthy()
    expect(screen.queryByText('Loading the slope…')).toBeNull()
  })

  it('say why there is no slope', async () => {
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Slope' }))
    expect(await screen.findByText('No completed reconstruction is available for this session.')).toBeTruthy()
  })
})

describe('the coverage', () => {
  it('is checked for the chosen area', async () => {
    const asked = show()
    expect(await screen.findByText('Coverage: not checked yet')).toBeTruthy()
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Area' }), 'South field')
    await press('Check coverage')
    await waitFor(() => expect(asked).toHaveBeenCalledWith(
      '/coverage/run?session_id=4&target_area_id=8', expect.objectContaining({ method: 'POST' }),
    ))
  })

  it('shows its area and its gaps, and is never rounded up to all of it', async () => {
    show({ coverage: RESULT })
    expect(await screen.findByText('Coverage: 99%, the gaps are yellow')).toBeTruthy()
    // The gaps are filled, the area is not.
    await waitFor(() => expect(shapes().map(look).sort()).toEqual([[MARK, MARK], ['none', MARK]]))
    expect(screen.getByRole('button', { name: 'Run again' })).toBeTruthy()

    // The result is about the other area.
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Area' }), 'South field')
    expect(screen.getByText('Coverage: not checked yet')).toBeTruthy()
    expect(shapes().map(look)).toEqual([['none', MARK]])
  })

  it('says when there are no gaps', async () => {
    show({ coverage: { ...RESULT, coverage_pct: 100, gap_geojson: null } })
    expect(await screen.findByText('Coverage: 100%, no gaps')).toBeTruthy()
  })

  it('says that a check failed', async () => {
    show({ check: () => jsonResponse({ detail: 'Target area not found' }, 404) })
    await userEvent.click(await screen.findByRole('button', { name: 'Check coverage' }))
    expect(await screen.findByText('Target area not found')).toBeTruthy()
  })

  it('needs an area, drawn in Plan', async () => {
    show({ areas: [] })
    await userEvent.click(await screen.findByRole('button', { name: 'Open Plan' }))
    expect(useMapStore.getState().requestedTab).toBe('plan')
  })

  it('needs photos with a footprint', async () => {
    show({ footprints: [] })
    expect(await screen.findByText(/No photo has a footprint/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Check coverage' })).toBeNull()
  })
})

it('starts with the picture of the settings, until one is chosen on the map', async () => {
  show({ picture: 'osm' })
  expect(await screen.findByText('© OpenStreetMap contributors')).toBeTruthy()
  const choice = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Basemap' })
  expect(choice.value).toBe('osm')
  await userEvent.selectOptions(choice, 'Esri Satellite')
  expect(screen.getByText('© Esri')).toBeTruthy()
  cleanup()
  show({ picture: 'osm' })
  expect(await screen.findByText('© Esri')).toBeTruthy()
})

it('names whose map it is, and zooms as far as the map goes', async () => {
  show()
  expect(await screen.findByText('© Esri')).toBeTruthy()
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Basemap' }), 'Offline tiles')
  expect(screen.getByText('Local offline tiles')).toBeTruthy()
  expect(screen.getByText(/expects local tiles at \/tiles\/\{z\}\/\{x\}\/\{y\}.png/)).toBeTruthy()

  const zoomIn = screen.getByRole('button', { name: 'Zoom in' })
  // The photos fill the map one step before the last.
  expect(zoomIn.getAttribute('aria-disabled')).toBe('false')
  await userEvent.click(zoomIn)
  await waitFor(() => expect(zoomIn.getAttribute('aria-disabled')).toBe('true'))
  await press('Zoom out')
  await waitFor(() => expect(zoomIn.getAttribute('aria-disabled')).toBe('false'))
})

it('shows one panel at a time where there is little room', async () => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 366, 600))
  show()
  const layers = await screen.findByRole('button', { name: 'Layers' })
  expect(card().getByRole('heading', { name: 'Choose a photo' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Slope' })).toBeNull()
  await userEvent.click(layers)
  const panel = within(screen.getByRole('region', { name: 'Layers' }))
  expect(panel.getByRole('button', { name: 'Slope' })).toBeTruthy()
  expect(panel.getByRole('combobox', { name: 'Basemap' })).toBeTruthy()
  expect(screen.queryByRole('region', { name: 'Photo' })).toBeNull()
  await userEvent.keyboard('{Escape}')
  expect(document.activeElement).toBe(layers)
  expect(card().getByRole('heading', { name: 'Choose a photo' })).toBeTruthy()
})

describe('photos without a location', () => {
  const NONE = 'No photo in this session has a location'
  const NO_GPS = [photo(1, { latitude: null, longitude: null })]

  it('replace the map with what helps', async () => {
    show({ photos: NO_GPS, footprints: [] })
    expect(await screen.findByText(NONE)).toBeTruthy()
    expect(document.querySelector('.leaflet-container')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open 3D' })).toBeNull()
    await press('Open GPS Sync')
    expect(useMapStore.getState().requestedTab).toBe('gps-sync')
    await press('Open Frames')
    expect(useMapStore.getState().requestedTab).toBe('review')
  })

  it('still have a 3D scene to open', async () => {
    show({ photos: NO_GPS, footprints: [], jobs: [{ id: 3, session_id: 4, status: 'complete', step: 'done' }] })
    await userEvent.click(await screen.findByRole('button', { name: 'Open 3D' }))
    expect(useMapStore.getState().requestedTab).toBe('splat')
  })

  it('are not told from half an answer', async () => {
    show({ photos: 'pending', footprints: [] })
    expect(await screen.findByText('Loading the photos…')).toBeTruthy()
    expect(screen.queryByText(NONE)).toBeNull()
  })

  it('are not told during an import, which draws what has come in', async () => {
    show({ photos: [], footprints: [outline(1), outline(2)], progress: { status: 'running', processed: 2, total: 8 } })
    expect(await screen.findByText('Importing: 2 of 8 photos')).toBeTruthy()
    await waitFor(() => expect(shapes().filter((path) => path.getAttribute('stroke') === PLAIN_MARK)).toHaveLength(2))
    expect(screen.getByRole('button', { name: 'Photos' })).toBeTruthy()
    expect(screen.queryByText(NONE)).toBeNull()
  })

  it.each([
    ['photos', { photos: { detail: 'gone' }, photosStatus: 404, footprints: [] }],
    ['footprints', { photos: NO_GPS, footprintsStatus: 404 }],
  ])('are not told when the %s cannot be read', async (what, api) => {
    show(api)
    expect(await screen.findByText(new RegExp(`Could not load the ${what}`))).toBeTruthy()
    expect(screen.queryByText(NONE)).toBeNull()
    expect(document.querySelector('.leaflet-container')).toBeNull()
  })
})
