// @vitest-environment jsdom
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ReviewTab from './ReviewTab'
import { useMapStore } from '../../shared/stores/mapStore'

const image = {
  id: 1,
  session_id: 42,
  filename: 'frame-001.jpg',
  filepath: '/imports/frame-001.jpg',
  thumb_path: null,
  timestamp: null,
  latitude: null,
  longitude: null,
  altitude_m: null,
  original_latitude: null,
  original_longitude: null,
  original_altitude_m: null,
  synced_latitude: null,
  synced_longitude: null,
  synced_altitude_m: null,
  gps_source: 'exif',
  yaw: null,
  gimbal_pitch: null,
  width: null,
  height: null,
  focal_length_mm: null,
  sharpness_score: null,
  brightness_score: null,
  colmap_error_px: null,
  flag: 'good' as const,
  usable: true,
  notes: null,
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function renderReviewTab() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <ReviewTab />
    </QueryClientProvider>,
  )
  return queryClient
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useMapStore.setState({ selectedSessionId: null })
  // The Review filters deep-link into the URL; do not carry them into the next test.
  window.history.replaceState(null, '', window.location.pathname)
})

describe('ReviewTab frame selection clearing', () => {
  it('does not clear on Escape outside the grid and requires confirmation before persisting a clear', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/images?session_id=42') return jsonResponse([image])
      if (url === '/reconstruction/frame-selection/42') return jsonResponse({ image_ids: [1] })
      if (url === '/reconstruction/frame-selection' && init?.method === 'POST') return jsonResponse(undefined)
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    useMapStore.setState({ selectedSessionId: 42 })

    renderReviewTab()
    await screen.findByText('1 selected for reconstruction')

    await userEvent.keyboard('{Escape}')
    expect(fetchMock).not.toHaveBeenCalledWith(
      '/reconstruction/frame-selection',
      expect.objectContaining({ method: 'POST' }),
    )

    const grid = document.querySelector('.fm-review-grid')
    if (!(grid instanceof HTMLDivElement)) throw new Error('Review grid not found')
    grid.focus()
    expect(document.activeElement).toBe(grid)
    grid.focus()
    await userEvent.keyboard('{Escape}')
    expect(await screen.findByRole('alertdialog')).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalledWith(
      '/reconstruction/frame-selection',
      expect.objectContaining({ method: 'POST' }),
    )

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.getByRole('alertdialog')).toBeTruthy()
    expect(screen.getByText('Clear reconstruction selection?')).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalledWith(
      '/reconstruction/frame-selection',
      expect.objectContaining({ method: 'POST' }),
    )

    await userEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/reconstruction/frame-selection',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ session_id: 42, image_ids: [] }) }),
    ))
  })
})

describe('ReviewTab unscored frames', () => {
  function stubImages(images: unknown[]) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/images?session_id=42') return jsonResponse(images)
      if (url === '/reconstruction/frame-selection/42') return jsonResponse({ image_ids: [] })
      throw new Error(`Unexpected request: ${url}`)
    }))
    useMapStore.setState({ selectedSessionId: 42 })
  }

  it('badges a frame whose quality scoring failed and offers it as a filter', async () => {
    stubImages([
      image,
      { ...image, id: 2, filename: 'frame-002.jpg', flag: 'unscored', usable: false },
    ])

    renderReviewTab()

    expect(await screen.findByRole('button', { name: 'Flag: Unscored, click to cycle' })).toBeTruthy()
    const filter = screen.getByRole('button', { name: /^1\s*Unscored$/ })
    await userEvent.click(filter)
    expect(screen.getByText('1 / 2 frames')).toBeTruthy()
    expect(screen.queryByText('frame-001.jpg')).toBeNull()
    expect(screen.getByText('frame-002.jpg')).toBeTruthy()
  })

  it('does not show the unscored filter when every frame was scored', async () => {
    stubImages([image])

    renderReviewTab()

    await screen.findByRole('button', { name: 'Flag: Good, click to cycle' })
    expect(screen.queryByRole('button', { name: /Unscored/ })).toBeNull()
  })
})

it('leads to GPS Sync', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => jsonResponse(url.startsWith('/images') ? [image] : { image_ids: [] })))
  useMapStore.setState({ selectedSessionId: 42, requestedTab: null })
  renderReviewTab()
  await userEvent.click(await screen.findByRole('button', { name: 'GPS Sync' }))
  expect(useMapStore.getState().requestedTab).toBe('gps-sync')
  useMapStore.setState({ requestedTab: null })
})

describe('ReviewTab usable count', () => {
  it.each([
    ['one photo is', () => screen.findByTitle('Mark as skip')],
    ['all shown photos are', () => screen.findByRole('button', { name: 'Skip all 1 shown' })],
  ])('refreshes the session after %s marked as skip', async (_label, findButton) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/images?session_id=42') return jsonResponse([image])
      if (url === '/reconstruction/frame-selection/42') return jsonResponse({ image_ids: [] })
      if (url === '/images/1' && init?.method === 'PATCH') return jsonResponse({ ...image, usable: false })
      if (url === '/images/bulk' && init?.method === 'PATCH') return jsonResponse({ updated: 1 })
      throw new Error(`Unexpected request: ${url}`)
    }))
    useMapStore.setState({ selectedSessionId: 42 })
    const queryClient = renderReviewTab()
    queryClient.setQueryData(['session', 42], { usable_count: 1 })
    queryClient.setQueryData(['session', 42, 'preflight'], { safe_to_reconstruct: 'yes' })

    await userEvent.click(await findButton())

    await waitFor(() => expect(queryClient.getQueryState(['session', 42])?.isInvalidated).toBe(true))
    await waitFor(() => expect(queryClient.getQueryState(['session', 42, 'preflight'])?.isInvalidated).toBe(true))
  })
})

describe('ReviewTab flag badge', () => {
  it.each([['good', 'blurry'], ['dark', 'good']])('cycles %s to %s', async (from, to) => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/images?session_id=42') return jsonResponse([{ ...image, flag: from }])
      if (url === '/reconstruction/frame-selection/42') return jsonResponse({ image_ids: [] })
      if (url === '/images/1' && init?.method === 'PATCH') return jsonResponse({ ...image, flag: to })
      return jsonResponse([])
    })
    vi.stubGlobal('fetch', fetchMock)
    useMapStore.setState({ selectedSessionId: 42 })
    renderReviewTab()

    await userEvent.click(await screen.findByRole('button', { name: /click to cycle/ }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/images/1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ flag: to }) }),
    ))
  })
})

it('retries both failed reads and retains visible frames when a later refresh fails', async () => {
  let down = true
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (down) return new Response('unavailable', { status: 503 })
    return jsonResponse(url.startsWith('/images?') ? [image] : { image_ids: [1] })
  }))
  useMapStore.setState({ selectedSessionId: 42 })
  const client = renderReviewTab()
  const retry = await screen.findByRole('button', { name: 'Try again' })
  expect(screen.queryByText('0 frames')).toBeNull()
  down = false
  await userEvent.click(retry)
  await screen.findByText('1 selected for reconstruction')
  down = true
  await client.invalidateQueries()
  await waitFor(() => expect(client.getQueryState(['images', 42])?.status).toBe('error'))
  expect(screen.getByText('1 selected for reconstruction')).toBeTruthy()
  expect(screen.queryByText('0 frames')).toBeNull()
})

describe('ReviewTab edit bar', () => {
  it.each([
    ['usable', /^Skip all 3 shown$/, 'Marked 3 photos as Skip.', false, [true, false, null]],
    ['flag', /^Flag all 3 shown as Blurry$/, 'Marked 3 photos as Blurry.', 'blurry', ['good', 'dark', null]],
  ] as const)('restores each earlier %s mark with one Undo', async (field, button, message, value, before) => {
    // Acts as the server, so what is on screen after a reload is what was saved.
    const rows = before.map((mark, i) => ({
      ...image, id: i + 1, filename: `frame-00${i + 1}.jpg`, [field]: mark,
    })) as Record<string, unknown>[]
    const marks = () => rows.map((row) => row[field])
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/images?session_id=42') return jsonResponse(rows)
      if (url === '/images/bulk') {
        const { image_ids, ...values } = JSON.parse(String(init!.body)) as { image_ids: number[] }
        const hit = rows.filter((row) => image_ids.includes(row.id as number))
        hit.forEach((row) => Object.assign(row, values))
        return jsonResponse({ updated: hit.length })
      }
      return jsonResponse({ image_ids: [] })
    }))
    useMapStore.setState({ selectedSessionId: 42 })
    const client = renderReviewTab()

    await userEvent.click(await screen.findByRole('button', { name: button }))
    expect(await screen.findAllByText(message)).toHaveLength(1)
    expect(marks()).toEqual([value, value, value])

    // Undo takes the focus, so Enter alone is enough.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Undo' }))
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull())
    expect(marks()).toEqual(before)
    await waitFor(() => expect((client.getQueryData(['images', 42]) as typeof rows).map((row) => row[field])).toEqual(before))
  })

  it('counts and changes only the photos the filter shows', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/images?session_id=42') return jsonResponse([
        image, { ...image, id: 2, filename: 'frame-002.jpg', flag: 'blurry' },
      ])
      return jsonResponse(url === '/images/bulk' ? { updated: 1 } : { image_ids: [] })
    })
    vi.stubGlobal('fetch', fetchMock)
    useMapStore.setState({ selectedSessionId: 42 })
    renderReviewTab()
    await screen.findByRole('button', { name: 'Skip all 2 shown' })
    await userEvent.click(screen.getByRole('button', { name: /^1\s*Blurry$/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Skip all 1 shown' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/images/bulk', expect.objectContaining({
      body: JSON.stringify({ image_ids: [2], usable: false }),
    })))
  })
})
