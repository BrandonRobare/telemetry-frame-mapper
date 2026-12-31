// level: component; area: ingest-import
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import ReviewTab from './ReviewTab'
import { useToast } from '../../shared/hooks/useToast'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import '../../test/dialog'

type Row = Record<string, unknown> & { id: number }

const row = (id: number, over: Partial<Row> = {}): Row => ({
  id, session_id: 42, filename: `DJI_000${id}.JPG`, thumb_path: `t/${id}.jpg`, timestamp: `2026-10-14T10:00:0${id}`,
  sharpness_score: 100 + id, brightness_score: 120, colmap_error_px: null, flag: 'good', usable: true, ...over,
})

/** Acts as the server, so what is on screen after a reload is what was saved. */
function serve(rows: Row[], ticks: number[] = [], over: (url: string, init: RequestInit) => Response | Promise<Response> | undefined = () => undefined) {
  const state = { rows, ticks }
  const fetchMock = mockApi((url, init) => {
    const special = over(url, init)
    if (special) return special
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    if (url === '/images?session_id=42') return jsonResponse(state.rows)
    if (url === '/reconstruction/frame-selection/42') return jsonResponse({ image_ids: state.ticks })
    if (url === '/reconstruction/frame-selection') {
      state.ticks = body.image_ids as number[]
      return new Response(null, { status: 204 })
    }
    if (url === '/images/bulk') {
      const { image_ids, ...mark } = body as { image_ids: number[] }
      state.rows = state.rows.map((r) => (image_ids.includes(r.id) ? { ...r, ...mark } : r))
      return jsonResponse({ updated: image_ids.length })
    }
    if (url === '/sessions/42/defects') return jsonResponse({ id: 1 }, 201)
    throw new Error(`Unexpected request: ${url}`)
  })
  return { state, sent: (url: string) => fetchMock.mock.calls.filter(([u, i]) => u === url && i?.method !== 'GET').map(([, i]) => JSON.parse(String(i!.body)) as unknown) }
}

async function open(...args: Parameters<typeof serve>) {
  const server = serve(...args)
  useMapStore.setState({ selectedSessionId: 42, requestedTab: null })
  const view = renderWithQuery(<ReviewTab />)
  await screen.findByRole('listbox', { name: 'Photos' })
  return { ...server, ...view }
}

const tiles = () => within(screen.getByRole('listbox', { name: 'Photos' })).queryAllByRole('option')
const names = () => tiles().map((t) => t.getAttribute('aria-label'))
const selected = () => tiles().flatMap((t, i) => (t.getAttribute('aria-selected') === 'true' ? [i + 1] : []))
const panel = () => within(screen.getByRole('complementary', { name: 'Selected photos' }))
const messages = () => useToast.getState().toasts.map((t) => t.message)
const click = (name: string | RegExp) => userEvent.click(screen.getByRole('button', { name }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  useMapStore.setState({ selectedSessionId: null, requestedTab: null })
  useToast.setState({ toasts: [] })
  // The filters are part of the address.
  window.history.replaceState(null, '', '/')
})

describe('a photo chosen on the map', () => {
  it('is selected, also where a filter would hide it, and only the first time', async () => {
    window.history.replaceState(null, '', '/?flag=blurry')
    useMapStore.setState({ targetPhotoId: 2 })
    const { unmount } = await open([row(1, { flag: 'blurry' }), row(2), row(3)])
    expect(names()).toHaveLength(3)
    expect(selected()).toEqual([2])
    expect(useMapStore.getState().targetPhotoId).toBeNull()
    unmount()
    window.history.replaceState(null, '', '/')
    await open([row(1), row(2), row(3)])
    expect(selected()).toEqual([1])
  })

  it('may be gone', async () => {
    window.history.replaceState(null, '', '/?flag=blurry')
    useMapStore.setState({ targetPhotoId: 9 })
    await open([row(1, { flag: 'blurry' }), row(2)])
    expect(names()).toHaveLength(1)
    expect(selected()).toEqual([1])
  })
})

describe('the photos', () => {
  it('say their number, why they are left out and whether they are ticked', async () => {
    await open([row(1), row(2, { flag: 'blurry', usable: false }), row(3), row(4, { usable: false })], [3])
    expect(names()).toEqual([
      'DJI_0001.JPG', 'DJI_0002.JPG, blurry, skipped', 'DJI_0003.JPG, ticked for reconstruction', 'DJI_0004.JPG, skipped',
    ])
    expect(tiles().map((t) => t.textContent)).toEqual(['0001', '0002Blurry, skipped', '0003Ticked', '0004Skipped'])
    expect(screen.getByText(/A run will use 1 photo/)).toBeTruthy()
  })

  it('are filtered by buttons that say how many there are', async () => {
    await open([row(1), row(2, { flag: 'blurry' })])
    expect(screen.getByText('A run will use 2 photos: every one marked usable.')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: 'Show' })).getAllByRole('button').map((b) => b.textContent))
      .toEqual(['All 2', 'Good 1', 'Blurry 1', 'No GPS 0', 'Dark 0', 'Bright 0', 'Select'])
    await click('Blurry 1')
    expect(names()).toEqual(['DJI_0002.JPG'])
    expect(window.location.search).toBe('?flag=blurry')
    expect(selected()).toEqual([1])
    await click('Dark 0')
    expect(panel().getByText('No photo to show')).toBeTruthy()
    await click('Show all 2')
    expect(tiles()).toHaveLength(2)
  })

  it('offer photos that could not be checked only when there are some', async () => {
    await open([row(1), row(2, { flag: 'unscored', usable: false })])
    await click('Unscored 1')
    expect(names()).toEqual(['DJI_0002.JPG, unscored, skipped'])
  })

  it('are sorted by time, or by reprojection error with unknown ones last', async () => {
    await open([row(1, { timestamp: null }), row(2, { colmap_error_px: 2 }), row(3, { timestamp: '2026-10-14T09:00:00', colmap_error_px: 0.5 })])
    expect(tiles().map((t) => t.dataset.id)).toEqual(['3', '2', '1'])
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Sort by' }), 'Reprojection error')
    expect(tiles().map((t) => t.dataset.id)).toEqual(['3', '2', '1'])
    expect(window.location.search).toBe('?sort=reproj')
  })

  it('lead to GPS Sync', async () => {
    await open([row(1)])
    await click('GPS Sync')
    expect(useMapStore.getState().requestedTab).toBe('gps-sync')
  })
})

describe('selecting', () => {
  const five = [1, 2, 3, 4, 5].map((id) => row(id, { usable: id !== 4 }))

  it('takes one with a click, a range with Shift and single ones with Cmd or Ctrl', async () => {
    await open(five)
    expect(selected()).toEqual([1])
    fireEvent.click(tiles()[1]!)
    fireEvent.click(tiles()[3]!, { shiftKey: true })
    expect(selected()).toEqual([2, 3, 4])
    fireEvent.click(tiles()[2]!, { metaKey: true })
    fireEvent.click(tiles()[0]!, { ctrlKey: true })
    expect(selected()).toEqual([1, 2, 4])
    expect(panel().getByText('3 photos selected')).toBeTruthy()
    expect(panel().getByRole('heading').textContent).toContain('0001')
  })

  it('is one stop for the Tab key, and goes on with the arrow keys', async () => {
    await open(five)
    expect(tiles().map((t) => t.tabIndex)).toEqual([0, -1, -1, -1, -1])
    tiles()[0]!.focus()
    await userEvent.keyboard('{ArrowRight}{ArrowRight}')
    expect(selected()).toEqual([3])
    expect(document.activeElement).toBe(tiles()[2])
    await userEvent.keyboard('{Shift>}{ArrowLeft}{/Shift}')
    expect(selected()).toEqual([2, 3])
    await userEvent.keyboard('{End}')
    expect(selected()).toEqual([5])
    await userEvent.keyboard('{ArrowRight}{Home}{ArrowLeft}')
    expect(selected()).toEqual([1])
  })

  it('goes up and down by a row, and to the end of a shorter last one', async () => {
    // The computer of the test draws nothing: two in a row.
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
      return Math.floor((Number(this.dataset.id) - 1) / 2) * 100
    })
    await open(five)
    tiles()[1]!.focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(selected()).toEqual([4])
    await userEvent.keyboard('{ArrowDown}')
    expect(selected()).toEqual([5])
    await userEvent.keyboard('{ArrowDown}{ArrowUp}')
    expect(selected()).toEqual([3])
    vi.restoreAllMocks()
  })

  it('selects all with A, the usable ones with U and none with Escape', async () => {
    const { sent } = await open(five, [2])
    tiles()[0]!.focus()
    await userEvent.keyboard('a')
    expect(selected()).toEqual([1, 2, 3, 4, 5])
    await userEvent.keyboard('u')
    expect(selected()).toEqual([1, 2, 3, 5])
    await userEvent.keyboard('{Escape}')
    expect(selected()).toEqual([])
    expect(panel().getByText('Nothing selected')).toBeTruthy()
    expect(panel().getByText('Choose a photo')).toBeTruthy()
    await userEvent.keyboard(' ')
    expect(selected()).toEqual([1])
    await click('Select all 5')
    await click('Clear')
    await click('Select usable 4')
    expect(selected()).toEqual([1, 2, 3, 5])
    expect(sent('/reconstruction/frame-selection')).toEqual([])
  })

  it('leaves the shortcuts of the browser alone', async () => {
    await open(five)
    tiles()[0]!.focus()
    expect(fireEvent.keyDown(tiles()[0]!, { key: 'a', metaKey: true })).toBe(true)
    expect(fireEvent.keyDown(tiles()[0]!, { key: 'Tab' })).toBe(true)
    expect(selected()).toEqual([1])
  })

  it('can be done by tapping', async () => {
    await open(five)
    await click('Select')
    expect(selected()).toEqual([])
    await userEvent.click(tiles()[1]!)
    await userEvent.click(tiles()[2]!)
    expect(selected()).toEqual([2, 3])
    await userEvent.click(tiles()[1]!)
    expect(selected()).toEqual([3])
    await click('Done')
    await userEvent.click(tiles()[4]!)
    expect(selected()).toEqual([5])
  })
})

describe('the photo beside them', () => {
  it('shows its numbers and steps through the photos', async () => {
    await open([row(1), row(2, { colmap_error_px: 1.44, sharpness_score: null }), row(3)])
    expect(panel().getByRole('heading').textContent).toMatch(/^0001 1 of 3, taken /)
    await click('Next photo')
    expect(panel().getByRole('heading').textContent).toContain('0002')
    expect(panel().getByText('1.4 px')).toBeTruthy()
    expect(panel().getAllByRole('definition').map((d) => d.textContent)).toEqual(['–', '120', '1.4 px'])
    await click('Previous photo')
    await click('Previous photo')
    expect(selected()).toEqual([1])
  })

  it('loads the original only once one rests on it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await open([row(1), row(2)])
    fireEvent.click(screen.getByRole('button', { name: 'Next photo' }))
    expect(screen.queryByTestId('original')).toBeNull()
    expect(panel().getByRole('img').getAttribute('src')).toContain('/images/2/thumb')
    act(() => vi.advanceTimersByTime(400))
    const original = screen.getByTestId('original')
    expect(original.getAttribute('src')).toContain('/images/2/file')
    fireEvent.load(original)
    expect(panel().getByRole('img').getAttribute('src')).toContain('/images/2/file')
  })

  it('says when a photo marked as used is still left out', async () => {
    await open([row(1), row(2)], [2])
    expect(panel().getByText(/^A run will not use this photo: /)).toBeTruthy()
    await click('Next photo')
    expect(panel().queryByText(/^A run will not use/)).toBeNull()
  })

  it('opens as a page of its own on a phone, and Back leads to the photos', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    await open([row(1), row(2)])
    const pushed = vi.spyOn(window.history, 'pushState')
    await userEvent.click(tiles()[1]!)
    expect(pushed).toHaveBeenCalledOnce()
    const page = document.querySelector('.fm-frames')!
    expect(page.hasAttribute('data-photo')).toBe(true)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Frames' }))
    await click('Frames')
    await waitFor(() => expect(page.hasAttribute('data-photo')).toBe(false))
    expect(document.activeElement).toBe(tiles()[1])
    pushed.mockRestore()
  })
})

describe('changing photos', () => {
  it('skips one photo and takes it back, by button and by key', async () => {
    const { state, client } = await open([row(1), row(2)])
    client.setQueryData(['session', 42], { usable_count: 2 })
    client.setQueryData(['session', 42, 'preflight'], { safe_to_reconstruct: 'yes' })
    await click('Skipped')
    expect(await screen.findByText('Now skipped: 0001.')).toBeTruthy()
    expect(names()[0]).toBe('DJI_0001.JPG, skipped')
    await waitFor(() => expect(client.getQueryState(['session', 42])?.isInvalidated).toBe(true))
    expect(client.getQueryState(['session', 42, 'preflight'])?.isInvalidated).toBe(true)
    tiles()[0]!.focus()
    await userEvent.keyboard('s')
    expect(await screen.findByText('Now used: 0001.')).toBeTruthy()
    await waitFor(() => expect(state.rows[0]!.usable).toBe(true))
  })

  it.each([
    ['usable', 'Skip 3 photos', 'Now skipped: 2 photos.', false, [true, false, true]],
    ['flag', 'Blurry', 'Now flagged Blurry: 3 photos.', 'blurry', ['good', 'dark', null]],
  ] as const)('gives every photo its earlier %s mark back with one Undo', async (field, name, message, value, before) => {
    const { state } = await open(before.map((mark, i) => row(i + 1, { [field]: mark })))
    const marks = () => state.rows.map((r) => r[field])
    const earlier = marks()
    await click('Select all 3')
    if (field === 'usable') await click(name)
    else await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Flag 3 photos' }), name)
    expect(await screen.findAllByText(message)).toHaveLength(1)
    await waitFor(() => expect(marks()).toEqual([value, value, value]))

    screen.getByRole('button', { name: 'Undo' }).focus()
    await userEvent.keyboard('{Enter}')
    expect(await screen.findByText('Undone.')).toBeTruthy()
    await waitFor(() => expect(marks()).toEqual(earlier))
    // The focus stays where it is, and the change can be made again.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Redo' }))
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(marks()).toEqual([value, value, value]))
  })

  it('says "Mixed" for flags that differ', async () => {
    await open([row(1), row(2, { flag: 'dark' })])
    await click('Select all 2')
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Flag 2 photos' }).selectedOptions[0]!.text).toBe('Mixed')
  })

  it('changes only photos that the filter shows', async () => {
    const { sent } = await open([row(1), row(2, { flag: 'blurry' })])
    await click('Select all 2')
    await click('Blurry 1')
    await click('Skipped')
    await waitFor(() => expect(sent('/images/bulk')).toEqual([{ usable: false, image_ids: [2] }]))
  })

  it('sends quick changes one after another, and reloads after the last', async () => {
    const { state, sent } = await open([row(1)])
    tiles()[0]!.focus()
    for (const name of ['DJI_0001.JPG, skipped', 'DJI_0001.JPG', 'DJI_0001.JPG, skipped']) {
      await userEvent.keyboard('s')
      await waitFor(() => expect(names()).toEqual([name]))
    }
    await waitFor(() => expect(sent('/images/bulk')).toHaveLength(3))
    expect(state.rows[0]!.usable).toBe(false)
    expect(names()).toEqual(['DJI_0001.JPG, skipped'])
  })

  it('says when a change was not saved, and shows what is stored', async () => {
    await open([row(1)], [], (url) => (url === '/images/bulk' ? jsonResponse({ updated: 0 }) : undefined))
    await click('Skipped')
    await waitFor(() => expect(messages()).toEqual(['The change to 0001 was not saved. Only 0 of 1 photos were changed.']))
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    await waitFor(() => expect(names()).toEqual(['DJI_0001.JPG']))
  })

  it('ticks and unticks all selected photos', async () => {
    const { state } = await open([row(1), row(2), row(3)], [2])
    await click('Select all 3')
    const box = screen.getByRole<HTMLInputElement>('checkbox', { name: 'For reconstruction' })
    expect(box.indeterminate).toBe(true)
    await userEvent.click(box)
    await waitFor(() => expect(state.ticks.toSorted()).toEqual([1, 2, 3]))
    expect(box.checked).toBe(true)
    await userEvent.click(box)
    await waitFor(() => expect(state.ticks).toEqual([]))
    expect(screen.getByText('A run will use 3 photos: every one marked usable.')).toBeTruthy()
  })

  it('says when ticks were not saved', async () => {
    await open([row(1)], [], (url) => (url === '/reconstruction/frame-selection' ? jsonResponse({ detail: 'Disk full' }, 507) : undefined))
    await userEvent.click(screen.getByRole('checkbox', { name: 'For reconstruction' }))
    expect((await screen.findByRole('alert')).textContent).toBe('The ticks were not saved. Disk full')
  })

  it('flags one defect on several photos', async () => {
    const { sent } = await open([row(1), row(2)])
    await click('Select all 2')
    await click('Flag a defect')
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Defect' }), 'Corrosion')
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Severity' }), 'High')
    await userEvent.type(screen.getByRole('textbox', { name: 'Note' }), ' seam ')
    await click('Save on 2 photos')
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Note' })).toBeNull())
    expect(sent('/sessions/42/defects')).toEqual([{ category: 'corrosion', severity: 'high', note: 'seam', image_ids: [1, 2] }])
  })

  it('keeps the form when a defect cannot be saved, and closes it with the selection', async () => {
    await open([row(1)], [], (url) => (url.endsWith('/defects') ? jsonResponse({ detail: 'Not now' }, 409) : undefined))
    await click('Flag a defect')
    await click('Save')
    expect((await screen.findByRole('alert')).textContent).toBe('Not now')
    await click('Clear')
    await userEvent.click(tiles()[0]!)
    expect(screen.queryByRole('textbox', { name: 'Note' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Flag a defect' })).toBeTruthy()
  })
})

describe('after the review', () => {
  it('keeps Undo when a change takes the last photo out of the filter', async () => {
    const { state } = await open([row(1, { flag: 'blurry' }), row(2)])
    await click('Blurry 1')
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Flag' }), 'Good')
    expect(await screen.findByText('No photo to show')).toBeTruthy()
    expect(panel().getByRole('button', { name: 'Frames' })).toBeTruthy() // the way back on a phone
    await click('Undo')
    await waitFor(() => expect(state.rows[0]!.flag).toBe('blurry'))
  })

  it('says which earlier change was not saved, and can still take back the last one', async () => {
    let fail: ((answer: Response) => void) | undefined
    const { state, sent } = await open([row(1), row(2)], [], (url) => (
      url === '/images/bulk' && !fail ? new Promise((resolve) => { fail = resolve }) : undefined
    ))
    tiles()[0]!.focus()
    await userEvent.keyboard('s{ArrowRight}s')
    await waitFor(() => expect(names()).toEqual(['DJI_0001.JPG, skipped', 'DJI_0002.JPG, skipped']))
    fail!(jsonResponse({ detail: 'The disk is full.' }, 400))
    await waitFor(() => expect(messages()).toEqual(['The change to 0001 was not saved. The disk is full.']))
    await click('Undo')
    await waitFor(() => expect(sent('/images/bulk')).toHaveLength(3))
    expect(state.rows.map((r) => r.usable)).toEqual([true, true])
    expect(messages()).toHaveLength(1)
  })

  it('gives a hand-picked set of ticks back', async () => {
    const { state } = await open([row(1), row(2), row(3)], [2])
    await click('Select all 3')
    await userEvent.click(screen.getByRole('checkbox', { name: 'For reconstruction' }))
    expect(await screen.findByText('Now ticked: 2 photos.')).toBeTruthy()
    await waitFor(() => expect(state.ticks).toHaveLength(3))
    await click('Undo')
    await waitFor(() => expect(state.ticks).toEqual([2]))
  })

  it('does not open a photo tapped twice while choosing several', async () => {
    await open([row(1), row(2), row(3)])
    await click('Select')
    await userEvent.click(tiles()[0]!)
    await userEvent.dblClick(tiles()[2]!)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(selected()).toEqual([1])
  })

  it('closes the full size on Back, and loads no original that a phone does not show', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    await open([row(1), row(2)])
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(screen.queryByTestId('original')).toBeNull()
    await userEvent.click(tiles()[1]!)
    expect(await screen.findByTestId('original')).toBeTruthy()
    await click('Show full size')
    expect(screen.getByRole('dialog')).toBeTruthy()
    act(() => { window.dispatchEvent(new PopStateEvent('popstate')) })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('without photos', () => {
  it('says that there is no session', () => {
    renderWithQuery(<ReviewTab />)
    expect(screen.getByText('No session selected')).toBeTruthy()
  })

  it('says that none were imported', async () => {
    serve([])
    useMapStore.setState({ selectedSessionId: 42, requestedTab: null })
    renderWithQuery(<ReviewTab />)
    await screen.findByText('No photos yet')
    await click('Open Overview')
    expect(useMapStore.getState().requestedTab).toBe('overview')
  })

  it('offers to try again, and keeps the photos when a later read fails', async () => {
    let down = true
    serve([row(1)], [1], () => (down ? new Response('unavailable', { status: 503 }) : undefined))
    useMapStore.setState({ selectedSessionId: 42 })
    const { client } = renderWithQuery(<ReviewTab />)
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load the photos.')
    down = false
    await click('Try again')
    await screen.findByRole('option', { name: 'DJI_0001.JPG, ticked for reconstruction' })
    down = true
    await client.invalidateQueries()
    await waitFor(() => expect(client.getQueryState(['images', 42])?.status).toBe('error'))
    expect(tiles()).toHaveLength(1)
  })
})
