// @vitest-environment jsdom
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import PlanTab from './PlanTab'
import { ErrorBoundary } from '../../ErrorBoundary'
import { useToast } from '../../shared/hooks/useToast'
import { useMapStore } from '../../shared/stores/mapStore'
import { mockApi } from '../../test/api'

vi.mock('./PlanMap', () => ({
  default: ({
    lanesGeoJSON,
    fit,
    onPolygonDrawn,
  }: {
    lanesGeoJSON: object | null
    fit: boolean
    onPolygonDrawn: (geojson: string) => void
  }) => (
    <>
      <button onClick={() => onPolygonDrawn('{"type":"Polygon","coordinates":[[[0,0],[1,0],[0,1],[0,0]]]}')}>Draw area</button>
      {lanesGeoJSON && <div data-testid="lanes-overlay" data-fit={fit}>{JSON.stringify(lanesGeoJSON)}</div>}
    </>
  ),
}))

vi.mock('./WeatherAdvisorPanel', () => ({ default: () => null }))

const plan = {
  id: 42,
  target_area_id: 7,
  altitude_ft: 200,
  side_overlap_pct: 0.7,
  forward_overlap_pct: 0.8,
  lane_count: 6,
  outside_transits: [],
  edge_distance_m: 0,
  edge_warnings: [],
  total_distance_m: 6000,
  batteries_estimated: 2,
  lanes_geojson: null,
  kml_path: '/exports/plan_42.kml',
  gpx_path: '/exports/plan_42.gpx',
}

const segments = [
  {
    index: 0, from_lane: 0, to_lane: 2, distance_m: 3000,
    landing_wpt: null, resume_wpt: null, lanes_geojson: null,
    kml_path: '/exports/plan_42_seg_0.kml', gpx_path: '/exports/plan_42_seg_0.gpx',
  },
  {
    index: 1, from_lane: 3, to_lane: 5, distance_m: 3000,
    landing_wpt: null, resume_wpt: null, lanes_geojson: null,
    kml_path: '/exports/plan_42_seg_1.kml', gpx_path: '/exports/plan_42_seg_1.gpx',
  },
]

/** The newest coverage check of session 4. */
const check = {
  id: 15, target_area_id: 7, session_ids: '4', covered_area_m2: 1, coverage_pct: 99.8,
  gap_geojson: '{"type":"Polygon","coordinates":[[[0,0],[1,0],[0,1],[0,0]]]}', overlap_geojson: null,
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** Session 4 is chosen in the bar. `reply` answers what is not about it. */
function openSession(
  reply: (url: string, init: RequestInit) => Response = (url) => { throw new Error(`Unexpected request: ${url}`) },
  newest: () => Response | Promise<Response> = () => jsonResponse(check), source = 'drone',
) {
  const api = mockApi((url, init) => {
    if (url === '/sessions') return jsonResponse([])
    if (url === '/sessions/4') return jsonResponse({ id: 4, name: 'Roof', source })
    if (url === '/coverage/results?session_id=4') return newest()
    return reply(url, init)
  })
  useMapStore.setState({ selectedSessionId: 4 })
  return api
}

const reflyButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Re-fly' })
/** What stands beside the button. */
const reflyNote = () => document.getElementById(reflyButton().getAttribute('aria-describedby')!)!.textContent

async function refly() {
  await waitFor(() => expect(reflyButton().disabled).toBe(false))
  await userEvent.click(reflyButton())
}

function renderPlanTab() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <PlanTab />
      </QueryClientProvider>
    </ErrorBoundary>,
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useToast.setState({ toasts: [] })
  useMapStore.setState({ selectedSessionId: null, requestedTab: null })
})

describe('PlanTab malformed lane geometry', () => {
  it.each([
    '{not valid JSON',
    '{"type":"LineString","coordinates":[["not-a-number",null]]}',
  ])('skips an unrenderable lanes overlay without firing the root ErrorBoundary', async (lanesGeoJSON) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/target-areas/')) return jsonResponse({ id: 7 })
      if (url.endsWith('/plans/generate')) {
        return jsonResponse({ ...plan, lanes_geojson: lanesGeoJSON })
      }
      throw new Error(`Unexpected request: ${url}`)
    }))
    renderPlanTab()

    await userEvent.click(screen.getByRole('button', { name: 'Draw area' }))
    await screen.findByText(/Target area saved/)
    await userEvent.click(screen.getByRole('button', { name: 'Generate plan' }))

    expect(await screen.findByText('Plan summary')).toBeTruthy()
    expect(screen.queryByText('Render error. Check console for details')).toBeNull()
    expect(screen.queryByTestId('lanes-overlay')).toBeNull()
  })
})

describe('PlanTab outside transits', () => {
  it('warns before download and clears the warning on a connected plan', async () => {
    const coordinates = [
      [[0, 0], [0, 1], [1, 1]], [[2, 1], [2, 0]],
      [[3, 0], [3, 1]], [[5, 1], [5, 0]],
    ]
    const lanes_geojson = JSON.stringify({
      type: 'GeometryCollection',
      geometries: coordinates.map(points => ({ type: 'LineString', coordinates: points })),
    })
    openSession((url) => {
      if (url.endsWith('/plans/generate-from-gaps')) {
        return jsonResponse({ ...plan, lanes_geojson, outside_transits: [2] })
      }
      if (url.endsWith('/target-areas/')) return jsonResponse({ id: 7 })
      if (url.endsWith('/plans/generate')) return jsonResponse(plan)
      throw new Error(`Unexpected request: ${url}`)
    })
    renderPlanTab()
    await refly()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toMatch(/outside the survey area/i)
    expect(alert.textContent).toMatch(/lane 3 to 4/)
    const route = JSON.parse(screen.getByTestId('lanes-overlay').textContent!)
    expect(route.features[0].geometry.coordinates).toEqual(coordinates.flat())
    expect(route.features[1].properties.outside).toBe(true)
    expect(route.features[1].geometry.coordinates).toEqual([[[3, 1], [5, 1]]])
    expect(screen.getByRole('button', { name: 'KML' })).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: 'Draw area' }))
    await screen.findByText(/Target area saved/)
    await userEvent.click(screen.getByRole('button', { name: 'Generate plan' }))
    await screen.findByText('Plan summary')
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('PlanTab segment downloads', () => {
  it('opens each selected segment download endpoint rather than the whole plan', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/target-areas/')) return jsonResponse({ id: 7 })
      if (url.endsWith('/plans/generate')) return jsonResponse(plan)
      if (url.endsWith('/plans/42/segments')) return jsonResponse(segments)
      throw new Error(`Unexpected request: ${url}`)
    }))
    const open = vi.fn()
    vi.stubGlobal('open', open)
    renderPlanTab()

    await userEvent.click(screen.getByRole('button', { name: 'Draw area' }))
    await screen.findByText(/Target area saved/)
    await userEvent.click(screen.getByRole('button', { name: 'Generate plan' }))
    await screen.findByText('Plan summary')
    await userEvent.click(screen.getByRole('button', { name: 'Split by battery' }))
    await screen.findByText('Battery segments (2)')

    const kmlButtons = screen.getAllByRole('button', { name: 'KML' })
    const gpxButtons = screen.getAllByRole('button', { name: 'GPX' })
    await userEvent.click(kmlButtons[1]!)
    await userEvent.click(gpxButtons[2]!)

    await waitFor(() => {
      expect(open).toHaveBeenCalledWith('/plans/42/segments/0/kml', '_blank')
      expect(open).toHaveBeenCalledWith('/plans/42/segments/1/gpx', '_blank')
    })
  })
})

describe('PlanTab terrain following', () => {
  function stubGenerate(reply: () => Response) {
    const sent: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/target-areas/')) return jsonResponse({ id: 7 })
      if (url.endsWith('/plans/generate')) {
        sent.push(JSON.parse(init!.body as string))
        return reply()
      }
      throw new Error(`Unexpected request: ${url}`)
    }))
    return sent
  }

  async function generate() {
    await userEvent.click(screen.getByRole('button', { name: 'Draw area' }))
    await screen.findByText(/Target area saved/)
    await userEvent.click(screen.getByRole('button', { name: 'Generate plan' }))
  }

  it('is off by default, is sent when ticked, and says what the altitudes mean', async () => {
    let terrain = false
    const sent = stubGenerate(() => jsonResponse({ ...plan, terrain_follow: terrain }))
    renderPlanTab()
    await generate()
    await screen.findByText('Plan summary')
    expect(sent[0]!.terrain_follow).toBe(false)
    expect(screen.queryByText(/above sea level, not above takeoff/)).toBeNull()

    terrain = true
    await userEvent.click(screen.getByRole('checkbox', { name: 'Follow terrain' }))
    await userEvent.click(screen.getByRole('button', { name: 'Generate plan' }))
    expect(await screen.findByText(/above sea level, not above takeoff/)).toBeTruthy()
    expect(sent[1]!.terrain_follow).toBe(true)
  })

  it('shows why no terrain plan was made and drops the previous flat one', async () => {
    let fail = false
    stubGenerate(() => fail
      ? new Response(JSON.stringify({ detail: 'No plan was made: 4 points have no elevation.' }), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      })
      : jsonResponse(plan))
    renderPlanTab()
    await generate()
    await screen.findByText('Plan summary')

    fail = true
    await userEvent.click(screen.getByRole('checkbox', { name: 'Follow terrain' }))
    await userEvent.click(screen.getByRole('button', { name: 'Generate plan' }))

    expect((await screen.findByRole('alert')).textContent).toMatch(/no elevation/)
    expect(screen.queryByRole('button', { name: 'KML' })).toBeNull()
  })
})

describe('PlanTab distance from edge', () => {
  it('sends the distance for both kinds of plan and shows the saved one with its warnings', async () => {
    const sent: Record<string, unknown>[] = []
    openSession((url, init) => {
      if (url.endsWith('/target-areas/')) return jsonResponse({ id: 7 })
      const body = JSON.parse(init.body as string)
      sent.push(body)
      return jsonResponse({
        ...plan,
        edge_distance_m: body.edge_distance_m,
        edge_warnings: body.edge_distance_m ? ['The distance splits the area'] : [],
        outside_transits: body.edge_distance_m ? [2] : [],
      })
    })
    renderPlanTab()
    await userEvent.click(screen.getByRole('button', { name: 'Draw area' }))
    await screen.findByText(/Target area saved/)
    await userEvent.click(screen.getByRole('button', { name: 'Generate plan' }))
    expect((await screen.findByText('Distance from edge')).parentElement!.textContent).toMatch(/0 m$/)
    expect(screen.queryByRole('alert')).toBeNull()

    const input = screen.getByRole('spinbutton', { name: 'Distance from edge (m)' })
    await userEvent.clear(input)
    await userEvent.type(input, '12.5')
    await userEvent.click(screen.getByRole('button', { name: 'Generate plan' }))
    expect(await screen.findByText('12.5 m')).toBeTruthy()
    const alerts = screen.getAllByRole('alert').map(alert => alert.textContent)
    expect(alerts[0]).toMatch(/splits the area/)
    expect(alerts[1]).toMatch(/outside the survey area or its 12.5 m edge distance/)

    await refly()
    await waitFor(() => expect(sent.map(body => body.edge_distance_m)).toEqual([0, 12.5, 12.5]))
  })

  it.each(['', '-3'])('does not plan with "%s" as the distance', async (text) => {
    openSession(() => jsonResponse({ id: 7 }))
    renderPlanTab()
    await userEvent.click(screen.getByRole('button', { name: 'Draw area' }))
    await screen.findByText(/Target area saved/)
    await waitFor(() => expect(reflyButton().disabled).toBe(false))
    const input = screen.getByRole('spinbutton', { name: 'Distance from edge (m)' })
    await userEvent.clear(input)
    if (text) await userEvent.type(input, text)
    for (const name of ['Generate plan', 'Re-fly']) {
      expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true)
    }
    expect(screen.getByText(/Enter 0 or more/)).toBeTruthy()
  })
})

describe('PlanTab flying the gaps again', () => {
  const lanes_geojson = '{"type":"LineString","coordinates":[[0,0],[0,1]]}'
  const gaps = [{ gap_index: 0, center: [0, 0], area_m2: 80, covered_fraction: 1 }]

  it('plans over the gaps of the newest check of the chosen session, and shows them on the map', async () => {
    const asked = openSession((url) => jsonResponse(
      url === '/plans/generate-from-gaps' ? { ...plan, lanes_geojson, gaps } : url === '/target-areas/' ? { id: 7 } : { ...plan, lanes_geojson },
    ))
    renderPlanTab()
    expect(reflyNote()).toBe('Loading…')
    expect(reflyButton().disabled).toBe(true)
    await refly()
    // 99.8% is not all of it.
    expect(reflyNote()).toBe('Roof: 99% covered')
    expect(await screen.findByText('Plan summary')).toBeTruthy()
    const [, init] = asked.mock.calls.find(([url]) => url === '/plans/generate-from-gaps')!
    expect(JSON.parse(init!.body as string).coverage_run_id).toBe(15)
    expect(screen.getByTestId('lanes-overlay').dataset.fit).toBe('true')

    // An area is drawn where the map already is.
    await userEvent.click(screen.getByRole('button', { name: 'Draw area' }))
    await screen.findByText(/Target area saved/)
    await userEvent.click(screen.getByRole('button', { name: 'Generate plan' }))
    await waitFor(() => expect(screen.getByTestId('lanes-overlay').dataset.fit).toBe('false'))
  })

  it.each([
    ['no check', null, 'Roof: not checked yet. Press “Check coverage” on the map in View.'],
    ['a check without gaps', { ...check, coverage_pct: 100, gap_geojson: null },
      'Roof: 100% covered, no gaps to fly. For another area, choose it on the map in View and press “Check coverage”.'],
  ])('is off with %s, says why and leads to the map', async (_, newest, why) => {
    openSession(undefined, () => jsonResponse(newest))
    renderPlanTab()
    await waitFor(() => expect(reflyNote()).toBe(why))
    expect(reflyButton().disabled).toBe(true)
    await userEvent.click(screen.getByRole('button', { name: 'Open Map' }))
    expect(useMapStore.getState().requestedTab).toBe('map')
  })

  it('is off without a session, and for a drive, which is never checked', async () => {
    renderPlanTab()
    expect(reflyNote()).toBe('No session selected. Choose a flight at the top.')
    expect(reflyButton().disabled).toBe(true)

    const asked = openSession(undefined, undefined, 'tesla')
    await waitFor(() => expect(reflyNote()).toBe('A drive has no coverage check. Choose a flight at the top.'))
    expect(reflyButton().disabled).toBe(true)
    expect(asked.mock.calls.map(([url]) => url)).not.toContain('/coverage/results?session_id=4')
  })

  it('says that the check could not be read', async () => {
    openSession(undefined, () => jsonResponse({ detail: 'boom' }, 500))
    renderPlanTab()
    expect(await screen.findByText(/Could not load the coverage check/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Re-fly' })).toBeNull()
  })
})

describe('PlanTab gap coverage', () => {
  it('lists the area and covered share of each gap', async () => {
    openSession(() => jsonResponse({
      ...plan,
      gaps: [
        { gap_index: 0, center: [1, 2], area_m2: 2462.4, covered_fraction: 1 },
        { gap_index: 1, center: [3, 4], area_m2: 80, covered_fraction: 0.625 },
      ],
    }))
    renderPlanTab()
    await refly()

    const rows = await screen.findAllByRole('listitem')
    expect(rows.map(row => row.textContent)).toEqual([
      'Gap 1 (2.00000, 1.00000): 2462 m², 100% covered',
      'Gap 2 (4.00000, 3.00000): 80 m², 62% covered',
    ])
  })
})

describe('PlanTab short coordinate arrays', () => {
  it('shows a dash for a gap centre with a missing value', async () => {
    openSession(() => jsonResponse({
      ...plan,
      gaps: [{ gap_index: 0, center: [1], area_m2: 80, covered_fraction: 1 }],
    }))
    renderPlanTab()
    await refly()

    expect((await screen.findByRole('listitem')).textContent).toBe('Gap 1 (—): 80 m², 100% covered')
  })
})

describe('PlanTab controls', () => {
  it('fills one button, and names every slider and list', () => {
    renderPlanTab()
    expect([...document.querySelectorAll('.fm-button[data-variant="primary"]')].map((button) => button.textContent)).toEqual(['Generate plan'])
    expect(screen.getAllByRole('slider').map((slider) => [slider.getAttribute('aria-label'), slider.getAttribute('aria-valuetext')])).toEqual([
      ['Altitude', '200 ft'], ['Side overlap', '75%'], ['Forward overlap', '80%'], ['Flight speed', '5.0 m/s'],
    ])
    expect(screen.getByRole('combobox', { name: 'Camera' })).toBeTruthy()
  })

  it('works out how often to take a photo, and says when that is too often for the drone', () => {
    renderPlanTab()
    const every = () => screen.getByText('Photo every').parentElement!.textContent
    const slow = every()
    fireEvent.change(screen.getByRole('slider', { name: 'Flight speed' }), { target: { value: '15' } })
    expect(every()).not.toBe(slow)
    expect(screen.getByText(/need about 2 s between two photos/)).toBeTruthy()
  })
})

describe('PlanTab check', () => {
  it.each<[{ valid: boolean; violations: string[]; warnings: string[]; info?: string[] }, string, string[]]>([
    [{ valid: false, violations: ['The way home is too low'], warnings: ['One lane only'], info: ['No terrain here'] }, 'Problem found', ['Problems', 'Warnings', 'Not checked']],
    [{ valid: true, violations: [], warnings: ['One lane only'], info: [] }, 'Check this', ['Warnings']],
    [{ valid: true, violations: [], warnings: [] }, 'No problem found', []],
  ])('says what was found in %j', async (result, word, parts) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/target-areas/')) return jsonResponse({ id: 7 })
      if (url.endsWith('/plans/generate')) return jsonResponse(plan)
      if (url.endsWith('/plans/42/validate')) return jsonResponse(result)
      throw new Error(`Unexpected request: ${url}`)
    }))
    renderPlanTab()
    await userEvent.click(screen.getByRole('button', { name: 'Draw area' }))
    await screen.findByText(/Target area saved/)
    await userEvent.click(screen.getByRole('button', { name: 'Generate plan' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Check plan' }))
    const found = (await screen.findByRole('heading', { name: 'Check' })).closest('section')!
    expect(found.textContent).toContain(word)
    expect([...found.querySelectorAll('h3')].map((part) => part.textContent)).toEqual(parts)
    expect([...found.querySelectorAll('li')].map((line) => line.textContent)).toEqual([...result.violations, ...result.warnings, ...result.info ?? []])
  })
})
