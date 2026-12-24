// level: component; area: frontend-shared
// Made-up drives in the open ocean.
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import TeslaRoute from './TeslaRoute'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../../shared/stores/mapStore'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  useMapStore.setState({ selectedSessionId: null, selectedProjectId: null, requestedTab: null })
})

const SECOND = 1_000_000

const sample = (t: number, over: Record<string, unknown> = {}) => ({
  t_us: t * SECOND, speed_mps: 10, heading_deg: 0, gear: 'drive', east_m: 0, north_m: t * 10, ...over,
})

/** 0 to 2 s going north, nothing from 2 to 6 s, then 6 to 8 s. */
const answer = (over: Record<string, unknown> = {}) => ({
  state: 'ok', message: null, start_us: 0, end_us: 8 * SECOND, has_position: true,
  segments: [
    { start_us: 0, end_us: 2 * SECOND, samples: [sample(0, { heading_deg: 359 }), sample(2, { heading_deg: 1 })] },
    { start_us: 6 * SECOND, end_us: 8 * SECOND, samples: [sample(6, { gear: 'reverse', speed_mps: -2 }), sample(8, { gear: null, speed_mps: null, heading_deg: null })] },
  ],
  gaps: [[2 * SECOND, 6 * SECOND]],
  ...over,
})

const drive = (digest: string, hour = '03') => ({
  digest, folder: 'RecentClips', event: '', start_time: `2026-01-02T${hour}:00:00`, minutes: 1,
  measurement_state: 'complete', window_saved: true,
})

function api({ drives = [drive('a')], routes = {} }: { drives?: unknown[]; routes?: Record<string, unknown> } = {}) {
  const asked: string[] = []
  mockApi((url) => {
    asked.push(url)
    const session = /sessions\/(\d+)\/tesla/.exec(url)?.[1]
    if (url.includes('/tesla/capture')) return jsonResponse({ manifest_state: 'ready', digest: 'm', total_groups: 1, offset: 0, groups: [{}] })
    if (url.endsWith('/route')) {
      const found = routes[`${session}/${url.split('/').at(-2)}`] ?? answer()
      return found instanceof Promise ? found : found instanceof Response ? found.clone() : jsonResponse(found)
    }
    if (url.endsWith('/drives')) return jsonResponse({ drives })
    return jsonResponse(null)
  })
  useMapStore.setState({ selectedSessionId: 4 })
  return asked
}

const slider = () => screen.findByRole('slider', { name: 'Time in the window' })
const seek = async (seconds: number) => fireEvent.change(await slider(), { target: { value: String(seconds * SECOND) } })
const value = (name: string) => screen.getByText(name, { selector: 'dt' }).nextElementSibling?.textContent
const marker = () => screen.queryByTestId('playhead')

it('says that no window is saved and offers Clips', async () => {
  const asked = api({ drives: [{ ...drive('a'), window_saved: false }] })
  renderWithQuery(<TeslaRoute visible />)
  expect(await screen.findByText(/No window is saved yet/)).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Open Clips' }))
  expect(useMapStore.getState().requestedTab).toBe('review')
  expect(asked.some((url) => url.endsWith('/route'))).toBe(false)
})

it('draws one line per segment with its start, end and a scale bar in metres', async () => {
  api()
  const { container } = renderWithQuery(<TeslaRoute visible />)
  expect(await screen.findByRole('img', { name: /Route from above, north up/ })).toBeTruthy()
  expect(container.querySelectorAll('polyline')).toHaveLength(2)
  expect(screen.getByText('Start')).toBeTruthy()
  expect(screen.getByText('End')).toBeTruthy()
  expect(screen.getByText(/^\d+ m$/)).toBeTruthy()
  expect(screen.getByText(/00:02\.0 to 00:06\.0/)).toBeTruthy()
})

it('says the values at the playhead, and what was not recorded', async () => {
  api()
  renderWithQuery(<TeslaRoute visible />)
  await seek(6)
  expect([value('Speed'), value('Gear'), value('Heading')]).toEqual(['7 km/h', 'Reverse', '0°'])
  await seek(8)
  expect([value('Speed'), value('Gear'), value('Heading')]).toEqual(['not recorded', 'not recorded', 'not recorded'])
  expect((await slider()).getAttribute('aria-valuetext')).toBe('00:08.0')
})

it('moves between two samples and turns the short way, but never across a gap', async () => {
  api()
  renderWithQuery(<TeslaRoute visible />)
  await seek(1)
  expect(value('Heading')).toBe('0°')
  expect(marker()?.getAttribute('transform')).toBe('translate(0 -10) rotate(0)')
  await seek(4)
  expect(screen.getByText('Nothing was recorded at this time.')).toBeTruthy()
  expect(marker()).toBeNull()
  expect(screen.queryByText('Speed', { selector: 'dt' })).toBeNull()
})

it('has nothing to draw without a position, and still scrubs', async () => {
  const bare = answer({
    has_position: false,
    segments: [{ start_us: 0, end_us: 8 * SECOND, samples: [sample(0, { east_m: null, north_m: null })] }],
    gaps: [],
  })
  api({ routes: { '4/a': bare } })
  renderWithQuery(<TeslaRoute visible />)
  expect(await screen.findByText(/No position was recorded/)).toBeTruthy()
  expect(screen.queryByRole('img')).toBeNull()
  await seek(1)
  expect(value('Speed')).toBe('36 km/h')
})

async function playing() {
  await slider()
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  fireEvent.click(screen.getByRole('button', { name: 'Play' }))
}
const pass = (seconds: number) => act(() => vi.advanceTimersByTime(seconds * 1000))

it('plays only on request, at real speed, and stops at the end', async () => {
  api()
  renderWithQuery(<TeslaRoute visible />)
  expect((await slider() as HTMLInputElement).value).toBe('0')
  await playing()
  await pass(1)
  expect((await slider() as HTMLInputElement).value).toBe(String(SECOND))
  await pass(20)
  expect((await slider() as HTMLInputElement).value).toBe(String(8 * SECOND))
  expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy()
  expect(vi.getTimerCount()).toBe(0)
  fireEvent.click(screen.getByRole('button', { name: 'Play' }))
  expect((await slider() as HTMLInputElement).value).toBe('0')
})

it('stops the timer when the panel is left, and does not start again by itself', async () => {
  api()
  const view = renderWithQuery(<TeslaRoute visible />)
  const show = (visible: boolean) =>
    view.rerender(<QueryClientProvider client={view.client}><TeslaRoute visible={visible} /></QueryClientProvider>)
  await playing()
  await pass(1)
  show(false)
  expect(vi.getTimerCount()).toBe(0)
  show(true)
  await pass(1)
  expect((screen.getByRole('slider') as HTMLInputElement).value).toBe(String(SECOND))
  expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy()
})

it('lets you choose among several drives with a window, without carrying on playing', async () => {
  api({ drives: [drive('a'), drive('b', '05')], routes: { '4/b': answer({ has_position: false, segments: [], gaps: [[0, 8 * SECOND]] }) } })
  renderWithQuery(<TeslaRoute visible />)
  await playing()
  await pass(1)
  vi.useRealTimers()
  await userEvent.click(screen.getByRole('radio', { name: /05:00:00/ }))
  expect(await screen.findByText(/No position was recorded/)).toBeTruthy()
  expect((await slider() as HTMLInputElement).value).toBe('0')
  expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy()
})

it('never shows the route of the session that was left', async () => {
  let late: (response: Response) => void = () => {}
  const slow = new Promise<Response>((resolve) => { late = resolve })
  const bare = answer({ has_position: false, segments: [], gaps: [] })
  const asked = api({ routes: { '4/a': slow, '5/a': bare } })
  renderWithQuery(<TeslaRoute visible />)
  await waitFor(() => expect(asked).toContain('/sessions/4/tesla/drives/a/route'))
  act(() => useMapStore.setState({ selectedSessionId: 5 }))
  expect(await screen.findByText(/No position was recorded/)).toBeTruthy()
  await act(async () => late(jsonResponse(answer())))
  expect(screen.queryByRole('img')).toBeNull()
})

it('says why there is no route and asks again on request', async () => {
  const gone = answer({ state: 'not_connected', message: 'The drive or folder with these recordings is not connected.', segments: [], gaps: [], has_position: false })
  const asked = api({ routes: { '4/a': gone } })
  renderWithQuery(<TeslaRoute visible />)
  expect(await screen.findByText(/not connected/)).toBeTruthy()
  expect(screen.queryByRole('slider')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await waitFor(() => expect(asked.filter((url) => url.endsWith('/route'))).toHaveLength(2))
})

it('shows a refusal in the server words', async () => {
  api({ routes: { '4/a': jsonResponse({ detail: 'a clip changed since it was inspected' }, 409) } })
  renderWithQuery(<TeslaRoute visible />)
  expect((await screen.findByRole('alert')).textContent).toContain('a clip changed')
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
})
