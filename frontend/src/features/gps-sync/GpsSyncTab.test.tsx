// @vitest-environment jsdom
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import GpsSyncTab from './GpsSyncTab'
import { useMapStore } from '../../shared/stores/mapStore'
import { useToast } from '../../shared/hooks/useToast'

function renderGpsSyncTab() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <GpsSyncTab />
    </QueryClientProvider>,
  )
}

async function selectFlightLog(file: File) {
  const input = document.querySelector('input[type="file"]')
  if (!(input instanceof HTMLInputElement)) throw new Error('Flight log input not found')
  await userEvent.upload(input, file)
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useMapStore.setState({ selectedSessionId: null })
  useToast.setState({ toasts: [] })
})

describe('GpsSyncTab flight-log upload', () => {
  it('opens the file chooser', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })))
    useMapStore.setState({ selectedSessionId: 42 })
    const { container } = renderGpsSyncTab()
    const chosen = vi.spyOn(container.querySelector<HTMLInputElement>('input[type="file"]')!, 'click')
    await userEvent.click(screen.getByRole('button', { name: 'Choose flight log (.csv)' }))
    expect(chosen).toHaveBeenCalledOnce()
  })

  it('posts the file and session_id together as multipart form data', async () => {
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      async () => new Response('{}', { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)
    useMapStore.setState({ selectedSessionId: 42 })

    renderGpsSyncTab()
    const file = new File(['time(millisecond),OSD.latitude,OSD.longitude,OSD.altitude[m]\n'], 'flight.csv', {
      type: 'text/csv',
    })
    await selectFlightLog(file)

    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/flight-logs/upload')).toHaveLength(1))
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/flight-logs/upload')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('include')
    expect(init.body).toBeInstanceOf(FormData)
    const body = init.body as FormData
    expect(body.get('file')).toBe(file)
    expect(body.get('session_id')).toBe('42')
    // An empty flight-start field sends nothing, so absolute-time logs upload as before.
    expect(body.has('start_time')).toBe(false)
  })

  it('sends the flight start field as a UTC ISO 8601 start_time when filled', async () => {
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      async () => new Response('{}', { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)
    useMapStore.setState({ selectedSessionId: 42 })

    renderGpsSyncTab()
    // user-event does not model the native datetime-local picker.
    fireEvent.change(screen.getByLabelText('Flight start (UTC)'), {
      target: { value: '2024-06-15T10:30:05' },
    })
    await selectFlightLog(new File(['time(millisecond)\n'], 'flight.csv', { type: 'text/csv' }))

    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/flight-logs/upload')).toHaveLength(1))
    const body = fetchMock.mock.calls[0]![1]?.body as FormData
    // Read as UTC whatever the browser's zone: 10:30:05 in the field is 10:30:05Z.
    expect(body.get('start_time')).toBe('2024-06-15T10:30:05.000Z')
  })

  it('shows the relative-clock 422 detail at the flight start field', async () => {
    const detail =
      'Flight log timestamps are relative to the start of the flight (0 s to 600 s) and the ' +
      "log does not record when the flight started. Upload it again with start_time set to the flight's UTC start."
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ detail }), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      })),
    )
    useMapStore.setState({ selectedSessionId: 42 })

    renderGpsSyncTab()
    await selectFlightLog(new File(['time(millisecond)\n'], 'flight.csv', { type: 'text/csv' }))

    const message = await screen.findByText(detail)
    expect(screen.getAllByText(detail)).toHaveLength(1)
    const input = screen.getByLabelText('Flight start (UTC)')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(message.id)

    // Filling the field in clears the prompt.
    // user-event does not model the native datetime-local picker.
    fireEvent.change(input, { target: { value: '2024-06-15T10:30' } })
    expect(screen.queryByText(detail)).toBeNull()
  })

  it('shows the backend detail when the upload fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ detail: 'Session is not ready for GPS sync' }), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      })),
    )
    useMapStore.setState({ selectedSessionId: 42 })

    renderGpsSyncTab()
    await selectFlightLog(new File(['invalid'], 'flight.csv', { type: 'text/csv' }))

    expect(await screen.findByText('Session is not ready for GPS sync')).toBeTruthy()
  })
})

describe('GpsSyncTab photo time zone', () => {
  async function uploadWith(zoneUnknown: number) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const row = { offset_s: 0, matched: 0, total: 3, mean_abs_delta_s: null, zone_unknown: zoneUnknown }
      const body = url.startsWith('/flight-logs/offset-preview') ? [row] : url.startsWith('/flight-logs/match-preview') ? [] : {}
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    useMapStore.setState({ selectedSessionId: 42 })
    renderGpsSyncTab()
    await selectFlightLog(new File(['x'], 'flight.csv', { type: 'text/csv' }))
    await screen.findByLabelText('Step through previewed offsets')
  }

  it('explains the offset when photos do not record a time zone', async () => {
    await uploadWith(3)
    expect(screen.getByText(/3 photos do not record a time zone/)).toBeTruthy()
  })

  it('says nothing when every zone is known', async () => {
    await uploadWith(0)
    expect(screen.queryByText(/record a time zone/)).toBeNull()
  })
})

it('lists which photo gets which time, and applies it', async () => {
  const row = { adjusted_timestamp: 0, interpolation_ratio: 0.5, interpolated: true }
  const fetchMock = vi.fn(async (url: string) => {
    const body = url.startsWith('/flight-logs/offset-preview') ? []
      : url.startsWith('/flight-logs/match-preview') ? [
        { ...row, image_id: 1, filename: 'p1.jpg', matched_timestamp: 12.5, delta_s: 0.25 },
        { ...row, image_id: 2, filename: 'p2.jpg', matched_timestamp: null, delta_s: null, interpolated: false },
      ] : {}
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  useMapStore.setState({ selectedSessionId: 42 })
  renderGpsSyncTab()
  expect(screen.getByRole('button', { name: 'Apply to the photos' })).toHaveProperty('disabled', true)
  await selectFlightLog(new File(['x'], 'flight.csv', { type: 'text/csv' }))
  const cells = (await screen.findAllByRole('row')).slice(1).map((r) => [...r.children].map((c) => c.textContent))
  expect(cells).toEqual([['p1.jpg', '12.500', '50%', '0.25 s'], ['p2.jpg', '–', 'At the edge', '–']])
  expect(screen.getAllByRole('heading').map((h) => `${h.tagName} ${h.textContent}`))
    .toEqual(['H1 GPS Sync', 'H2 Flight log', 'H2 Time offset', 'H2 Matches'])
  await userEvent.click(screen.getByRole('button', { name: 'Apply to the photos' }))
  await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.startsWith('/flight-logs/apply'))).toBe(true))
})
