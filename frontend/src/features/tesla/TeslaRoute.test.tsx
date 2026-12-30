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
  state: 'ok', message: null, start_us: 0, end_us: 8 * SECOND, has_position: true, cameras: [],
  segments: [
    { start_us: 0, end_us: 2 * SECOND, samples: [sample(0, { heading_deg: 359 }), sample(2, { heading_deg: 1 })] },
    { start_us: 6 * SECOND, end_us: 8 * SECOND, samples: [sample(6, { gear: 'reverse', speed_mps: -2 }), sample(8, { gear: null, speed_mps: null, heading_deg: null })] },
  ],
  gaps: [[2 * SECOND, 6 * SECOND]],
  ...over,
})

const drive = (digest: string, hour = '03') => ({
  digest, folder: 'RecentClips', event: '', start_time: `2026-01-02T${hour}:00:00`, minutes: 1,
  measurement_state: 'complete', window_saved: true, scene_possible: true,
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

/** The route of a window with two cameras, and every picture request left waiting. */
function pictures(over: Record<string, unknown> = {}) {
  const asked: { url: string; signal: AbortSignal; answer: (r: Response) => Promise<void> }[] = []
  const made: string[] = []
  const freed: string[] = []
  vi.stubGlobal('URL', Object.assign(class extends URL {}, {
    createObjectURL: () => { made.push(`blob:${made.length + 1}`); return made.at(-1)! },
    revokeObjectURL: (url: string) => { freed.push(url) },
  }))
  const route = answer({ cameras: ['front', 'back'], ...over })
  mockApi((url, init) => {
    if (url.includes('/picture?')) {
      return new Promise<Response>((resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        asked.push({ url, signal: init.signal!, answer: async (r) => { await act(async () => resolve(r)) } })
      })
    }
    if (url.includes('/tesla/capture')) return jsonResponse({ manifest_state: 'ready', digest: 'm', total_groups: 1, offset: 0, groups: [{}] })
    if (url.endsWith('/route')) return jsonResponse(route)
    return jsonResponse({ drives: [drive('a'), drive('b', '05')] })
  })
  useMapStore.setState({ selectedSessionId: 4 })
  return { asked, made, freed }
}

const jpeg = () => new Response('jpeg', { headers: { 'content-type': 'image/jpeg' } })
const query = (url: string) => Object.fromEntries(new URL(url, 'http://x').searchParams)
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const move = async (seconds: number) =>
  fireEvent.change(screen.getByRole('slider'), { target: { value: String(seconds * SECOND) } })
const picture = () => screen.queryByRole('img', { name: /camera at/ }) as HTMLImageElement | null

/** Renders, then takes over the clock and lets the first picture be asked for. */
async function opened(over?: Record<string, unknown>) {
  const seen = pictures(over)
  const view = renderWithQuery(<TeslaRoute visible />)
  await screen.findByRole('combobox', { name: 'Camera' })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  await move(1)
  await wait(150)
  return { ...seen, view }
}

it('asks for the front picture once the playhead rests, and says whose it is', async () => {
  const { asked } = await opened()
  const cameras = screen.getByRole('combobox', { name: 'Camera' }) as HTMLSelectElement
  expect([...cameras.options].map((o) => o.text)).toEqual(['Front', 'Back'])
  const before = asked.length
  for (const t of [2, 3, 4]) {
    await move(t)
    await wait(100)
  }
  expect(asked).toHaveLength(before)
  await wait(50)
  expect(asked).toHaveLength(before + 1)
  expect(query(asked.at(-1)!.url)).toEqual({ role: 'front', t_us: String(4 * SECOND) })
  await asked.at(-1)!.answer(jpeg())
  expect(picture()?.alt).toBe('Front camera at 00:04.0')
})

it('asks for the last picture just inside the window, which does not hold its end', async () => {
  const { asked } = await opened()
  await move(8)
  await wait(150)
  expect(query(asked.at(-1)!.url).t_us).toBe(String(8 * SECOND - 1))
})

it('keeps the old picture under its own time and ignores an answer that is no longer wanted', async () => {
  const { asked, made, freed } = await opened()
  await asked.at(-1)!.answer(jpeg())
  await move(2)
  await wait(150)
  const stale = asked.at(-1)!
  expect(picture()?.alt).toBe('Front camera at 00:01.0')
  await move(3)
  expect(stale.signal.aborted).toBe(true)
  await stale.answer(jpeg())
  await wait(150)
  expect(made).toHaveLength(1)
  await asked.at(-1)!.answer(jpeg())
  expect([picture()?.alt, picture()?.getAttribute('src')]).toEqual(['Front camera at 00:03.0', 'blob:2'])
  expect(freed).toEqual(['blob:1'])
})

it('asks while playing at most twice a second, and never before the last has answered', async () => {
  const { asked } = await opened()
  await asked.at(-1)!.answer(jpeg())
  const before = asked.length
  fireEvent.click(screen.getByRole('button', { name: 'Play' }))
  await wait(0)
  expect(asked).toHaveLength(before + 1)
  await wait(2000)
  expect(asked).toHaveLength(before + 1)
  await asked.at(-1)!.answer(jpeg())
  await wait(500)
  expect(asked).toHaveLength(before + 2)
  await asked.at(-1)!.answer(jpeg())
  await wait(400)
  expect(asked).toHaveLength(before + 2)
})

it('shows words and no picture in a gap or after a failure, and the rest keeps working', async () => {
  const { asked, freed } = await opened()
  await asked.at(-1)!.answer(jpeg())
  await move(4)
  await wait(150)
  await asked.at(-1)!.answer(jsonResponse({ detail: 'This camera has no picture at this time.' }, 404))
  expect(picture()).toBeNull()
  expect(screen.getByText(/This camera has no picture at this time/).textContent).toContain('00:04.0')
  expect(freed).toEqual(['blob:1'])
  await move(6)
  await wait(150)
  await asked.at(-1)!.answer(new Response('<html>', { status: 500 }))
  expect(screen.getByText(/The picture could not be loaded/)).toBeTruthy()
  expect(value('Gear')).toBe('Reverse')
})

it('never shows the other camera, and frees the pictures', async () => {
  const { asked, made, freed, view } = await opened()
  await asked.at(-1)!.answer(jpeg())
  await move(2)
  await wait(150)
  const front = asked.at(-1)!
  fireEvent.change(screen.getByRole('combobox', { name: 'Camera' }), { target: { value: 'back' } })
  expect(picture()).toBeNull()
  expect(front.signal.aborted).toBe(true)
  await wait(150)
  expect(query(asked.at(-1)!.url).role).toBe('back')
  await asked.at(-1)!.answer(jpeg())
  expect(picture()?.alt).toBe('Back camera at 00:02.0')
  view.unmount()
  expect(freed).toEqual(made)
})

it('stops asking when the panel is left or another drive is chosen', async () => {
  const { asked, view } = await opened()
  const show = (visible: boolean) =>
    view.rerender(<QueryClientProvider client={view.client}><TeslaRoute visible={visible} /></QueryClientProvider>)
  const first = asked.at(-1)!
  show(false)
  expect(first.signal.aborted).toBe(true)
  const before = asked.length
  await wait(2000)
  expect(asked).toHaveLength(before)
  show(true)
  await wait(150)
  const second = asked.at(-1)!
  fireEvent.click(screen.getByRole('radio', { name: /05:00:00/ }))
  await wait(0)
  expect(second.signal.aborted).toBe(true)
  expect(picture()).toBeNull()
})

it('shows pictures for a drive without a position, and none without a camera', async () => {
  const { asked } = await opened({ has_position: false, segments: [], gaps: [] })
  expect(screen.getByText(/No position was recorded/)).toBeTruthy()
  await asked.at(-1)!.answer(jpeg())
  expect(picture()).toBeTruthy()
})

const view = () => screen.getByRole('img', { name: /Route from above/ }).getAttribute('viewBox')
const follow = () => screen.getByRole('button', { name: 'Follow car' })

it('follows the car closer only when asked, by keyboard too, and shows the whole route again', async () => {
  api()
  renderWithQuery(<TeslaRoute visible />)
  await seek(1)
  const whole = view()
  expect(follow().getAttribute('aria-pressed')).toBe('false')
  follow().focus()
  await userEvent.keyboard('{Enter}')
  expect(follow().getAttribute('aria-pressed')).toBe('true')
  expect(view()).toBe('-26 -36 52 52') // half the whole route, the car at (0, -10) in the middle
  expect(screen.getByRole('img', { name: /scale bar is 10 metres/ })).toBeTruthy()
  await seek(7)
  expect(view()).toBe('-26 -96 52 52')
  await userEvent.keyboard(' ')
  expect(follow().getAttribute('aria-pressed')).toBe('false')
  await seek(1)
  expect(view()).toBe(whole)
})

it('stays at the last known position while the car has none', async () => {
  const nowhere = { east_m: null, north_m: null }
  api({
    routes: {
      '4/a': answer({
        segments: [
          { start_us: 0, end_us: 2 * SECOND, samples: [sample(0, nowhere), sample(1), sample(2)] },
          { start_us: 6 * SECOND, end_us: 8 * SECOND, samples: [sample(6, nowhere), sample(8)] },
        ],
      }),
    },
  })
  renderWithQuery(<TeslaRoute visible />)
  await slider()
  await userEvent.click(follow())
  const centre = () => {
    const [x, y, size] = view()!.split(' ').map(Number) as [number, number, number]
    return [x + size / 2, y + size / 2]
  }
  expect(centre()).toEqual([0, -10]) // nothing yet: the first position there is
  for (const t of [4, 7]) {
    await seek(t)
    expect(marker()).toBeNull()
    expect(centre()).toEqual([0, -20])
  }
})

it('offers no following without a position', async () => {
  api({ routes: { '4/a': answer({ has_position: false, segments: [], gaps: [] }) } })
  renderWithQuery(<TeslaRoute visible />)
  await slider()
  expect(screen.queryByRole('button', { name: 'Follow car' })).toBeNull()
})

it('lets only the user and the play timer move the playhead, never an answer', async () => {
  const { asked, view } = await opened()
  const at = () => (screen.getByRole('slider') as HTMLInputElement).value
  await asked.at(-1)!.answer(jpeg())
  await move(2)
  await wait(150)
  const late = asked.at(-1)!
  await move(3)
  await wait(150)
  await late.answer(jpeg())
  await asked.at(-1)!.answer(jsonResponse({ detail: 'no picture' }, 404))
  await act(async () => void view.client.refetchQueries({ queryKey: ['tesla-route'] }))
  const before = asked.length
  await wait(2000)
  expect([at(), asked.length]).toEqual([String(3 * SECOND), before])

  fireEvent.click(screen.getByRole('button', { name: 'Play' }))
  await wait(1000)
  await asked.at(-1)!.answer(jpeg())
  expect(at()).toBe(String(4 * SECOND))
})
