// level: component; area: ingest-import
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ReviewTab from './ReviewTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../../shared/stores/mapStore'
import '../../test/dialog'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useMapStore.setState({ selectedSessionId: null })
  window.history.replaceState(null, '', '/')
})

const photo = (id: number, flag: string, usable = true) => ({
  id, filename: `p${id}.jpg`, flag, usable, thumb_path: `t/${id}.jpg`,
  sharpness_score: 100 + id, brightness_score: 120, colmap_error_px: null,
})

async function open() {
  const fetchMock = mockApi((url) => {
    if (url.startsWith('/images?')) return jsonResponse([photo(1, 'good'), photo(2, 'blurry', false), photo(3, 'good')])
    if (url === '/images/bulk') return jsonResponse({ updated: 1 })
    return jsonResponse({ image_ids: [] })
  })
  useMapStore.setState({ selectedSessionId: 4 })
  renderWithQuery(<ReviewTab />)
  const tile = await screen.findByRole('option', { name: 'p1.jpg' })
  tile.focus()
  await userEvent.keyboard('{Enter}')
  const dialog = screen.getByRole('dialog')
  return { tile, fetchMock, dialog, picture: () => within(dialog).getByRole('img').getAttribute('src') }
}

it('keeps the small copy until the original loads, and after it fails', async () => {
  const { dialog, picture } = await open()
  const original = within(dialog).getByTestId('original')
  expect(original.getAttribute('src')).toContain('/images/1/file')
  expect(picture()).toContain('/images/1/thumb')
  fireEvent.error(original)
  expect(picture()).toContain('/images/1/thumb')
  expect(within(dialog).getByText(/original cannot be shown/)).toBeTruthy()
})

it('swaps in the original once it has loaded', async () => {
  const { dialog, picture } = await open()
  fireEvent.load(within(dialog).getByTestId('original'))
  expect(picture()).toContain('/images/1/file')
})

it('closes on Escape and by button, giving the focus back to the photo', async () => {
  const { tile } = await open()
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
  await waitFor(() => expect(document.activeElement).toBe(tile))
  await userEvent.dblClick(tile)
  await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  // Still selected: Escape was meant for the large view.
  expect(tile.getAttribute('aria-selected')).toBe('true')
})

it('gives the focus to the photo looked at last', async () => {
  const { dialog } = await open()
  within(dialog).getByRole('button', { name: 'Close' }).focus() // as a browser does
  await userEvent.keyboard('{ArrowRight}{Escape}')
  expect(document.activeElement).toBe(screen.getByRole('option', { name: /^p2.jpg/ }))
})

it('steps through the photos as filtered, and the selection goes along', async () => {
  window.history.replaceState(null, '', '/?flag=good')
  const { dialog } = await open()
  const name = () => dialog.getAttribute('aria-label')
  await userEvent.keyboard('{ArrowLeft}')
  expect(name()).toBe('p1.jpg')
  await userEvent.keyboard('{ArrowRight}')
  expect(name()).toBe('p3.jpg')
  expect(screen.getByRole('option', { name: 'p3.jpg', hidden: true }).getAttribute('aria-selected')).toBe('true')
  await userEvent.keyboard('{ArrowRight}')
  expect(name()).toBe('p3.jpg')
  await userEvent.click(within(dialog).getByRole('button', { name: 'Previous photo' }))
  expect(name()).toBe('p1.jpg')
})

it('skips the photo with S, and keeps the other keys of the photos from working behind it', async () => {
  const { dialog, fetchMock } = await open()
  // A browser puts the focus into the window by itself.
  within(dialog).getByRole('button', { name: 'Close' }).focus()
  await userEvent.keyboard('aus')
  await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/images/bulk').map(([, init]) => String(init?.body)))
    .toEqual([JSON.stringify({ usable: false, image_ids: [1] })]))
})
