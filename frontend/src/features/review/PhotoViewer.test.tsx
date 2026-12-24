// level: component; area: frontend-shared
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ReviewTab from './ReviewTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useMapStore } from '../../shared/stores/mapStore'

// jsdom has the element but neither method.
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
})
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

async function open(name = 'p1.jpg') {
  const fetchMock = mockApi((url) => {
    if (url.startsWith('/images?')) return jsonResponse([photo(1, 'good'), photo(2, 'blurry', false), photo(3, 'good')])
    if (url === '/reconstruction/frame-selection/4') return jsonResponse({ image_ids: [] })
    return jsonResponse({})
  })
  useMapStore.setState({ selectedSessionId: 4 })
  renderWithQuery(<ReviewTab />)
  const thumb = await screen.findByRole('button', { name: `Enlarge ${name}` })
  await userEvent.click(thumb)
  return { thumb, fetchMock, dialog: screen.getByRole('dialog') }
}

it('says how many photos a run will use', async () => {
  await open()
  expect(screen.getByText('A run will use 2 photos: every one marked usable.')).toBeTruthy()
})

it('shows the photo with its details and whether a run uses it', async () => {
  const { dialog } = await open()
  expect(dialog.getAttribute('aria-label')).toBe('p1.jpg')
  expect(within(dialog).getByText('Good')).toBeTruthy()
  expect(within(dialog).getByText(/Sharpness 101/)).toBeTruthy()
  expect(within(dialog).getByText('A run will use this photo.')).toBeTruthy()
  expect(within(dialog).getByRole('button', { name: '✓ Usable' })).toBeTruthy()
  expect(within(dialog).getByRole('checkbox', { name: 'For reconstruction' })).toBeTruthy()
  await userEvent.click(within(dialog).getByRole('button', { name: 'Next photo' }))
  expect(within(dialog).getByText('A run will not use this photo: it is marked Skip.')).toBeTruthy()
})

it('keeps the thumbnail until the original loads, and after it fails', async () => {
  const { dialog } = await open()
  const original = within(dialog).getByTestId('original')
  expect(original.getAttribute('src')).toContain('/images/1/file')
  expect(within(dialog).getByRole('img', { name: 'p1.jpg' }).getAttribute('src')).toContain('/images/1/thumb')
  fireEvent.error(original)
  expect(within(dialog).getByRole('img', { name: 'p1.jpg' }).getAttribute('src')).toContain('/images/1/thumb')
  expect(within(dialog).getByText(/original cannot be shown/)).toBeTruthy()
})

it('swaps in the original once it has loaded', async () => {
  const { dialog } = await open()
  fireEvent.load(within(dialog).getByTestId('original'))
  expect(within(dialog).getByRole('img', { name: 'p1.jpg' }).getAttribute('src')).toContain('/images/1/file')
})

it('closes on Escape and by button, giving focus back to the thumbnail', async () => {
  const { thumb } = await open()
  await userEvent.keyboard('{ArrowRight}{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(thumb)
  await userEvent.click(thumb)
  await userEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(thumb)
})

it('steps through the photos as filtered, with the arrow keys too', async () => {
  window.history.replaceState(null, '', '/?flag=good')
  const { dialog } = await open()
  await userEvent.keyboard('{ArrowLeft}')
  expect(dialog.getAttribute('aria-label')).toBe('p1.jpg')
  await userEvent.keyboard('{ArrowRight}')
  expect(dialog.getAttribute('aria-label')).toBe('p3.jpg')
  await userEvent.keyboard('{ArrowRight}')
  expect(dialog.getAttribute('aria-label')).toBe('p3.jpg')
  await userEvent.click(within(dialog).getByRole('button', { name: 'Previous photo' }))
  expect(dialog.getAttribute('aria-label')).toBe('p1.jpg')
})

it('keeps the page shortcuts from firing behind it', async () => {
  const { fetchMock } = await open()
  await userEvent.keyboard('au{Escape}')
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([])
  expect(screen.queryByRole('alertdialog')).toBeNull()
})
