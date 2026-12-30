// level: component; area: platform-ops
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import SettingsTab from './SettingsTab'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { settingsFixture } from '../../test/settings'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState({}, '', '/') })

it('renders the selected settings form and updates the deep link when changing sections', async () => {
  mockApi(() => jsonResponse(settingsFixture))
  renderWithQuery(<SettingsTab />)
  expect(screen.getByRole('heading', { name: 'General' })).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Import & Ingest' }))
  expect(await screen.findByRole('heading', { name: 'Import & Ingest' })).toBeTruthy()
  expect(window.location.search).toContain('section=ingest')
  await userEvent.click(screen.getByRole('button', { name: 'Advanced' }))
  expect(await screen.findByText('Accepted Extensions')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Advanced' }))
  await waitFor(() => expect(screen.queryByText('Accepted Extensions')).toBeNull())
})

it('shows invalid ingest input and does not PATCH it, then saves a corrected value', async () => {
  window.history.replaceState({}, '', '/?section=ingest')
  const fetchMock = mockApi(() => jsonResponse(settingsFixture))
  renderWithQuery(<SettingsTab />)
  await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }))
  const quality = await screen.findByLabelText('Thumbnail JPEG Quality')
  await userEvent.clear(quality)
  await userEvent.type(quality, '0')
  expect(screen.getByText('Thumbnail JPEG quality must be at least 1')).toBeTruthy()
  const save = screen.getByRole('button', { name: 'Save changes' })
  expect((save as HTMLButtonElement).disabled).toBe(true)
  await userEvent.click(save)
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false)
  await userEvent.clear(quality)
  await userEvent.type(quality, '80')
  await userEvent.click(save)
  const request = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')
  expect(request?.[0]).toBe('/settings')
  expect(JSON.parse(String(request?.[1]?.body)).ingest.thumbnail_jpeg_quality).toBe(80)
})

it('marks the open section and leaves the page landmark to the app', async () => {
  mockApi(() => jsonResponse(settingsFixture))
  renderWithQuery(<SettingsTab />)
  expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeTruthy()
  expect(screen.queryByRole('main')).toBeNull()
  const general = screen.getByRole('button', { name: 'General' })
  expect(general.getAttribute('aria-current')).toBe('true')
  await userEvent.click(screen.getByRole('button', { name: 'Splat Training' }))
  expect(general.getAttribute('aria-current')).toBeNull()
  expect(await screen.findByRole('heading', { level: 3, name: 'quick preset' })).toBeTruthy()
})

it('offers only retry until saved settings arrive, and keeps the form on a failed refresh', async () => {
  const saved = { ...settingsFixture, general: { ...settingsFixture.general, target_crs: 'EPSG:32618', exports_dir: 'exports-client' } }
  let down = true
  mockApi(() => down ? jsonResponse({}, 503) : jsonResponse(saved))
  const { client } = renderWithQuery(<SettingsTab />)
  expect(screen.queryByLabelText('Target CRS')).toBeNull()
  const retry = await screen.findByRole('button', { name: 'Try again' })
  expect(screen.queryByLabelText('Default Basemap')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull()
  expect((screen.getByRole('button', { name: 'Reset all to defaults' }) as HTMLButtonElement).disabled).toBe(true)
  down = false
  await userEvent.click(retry)
  expect(await screen.findByDisplayValue('EPSG:32618')).toBeTruthy()
  await userEvent.selectOptions(screen.getByLabelText('Default Basemap'), 'osm')

  down = true
  await client.invalidateQueries({ queryKey: ['settings'] })
  await screen.findByRole('button', { name: 'Try again' })
  expect(screen.getByDisplayValue('exports-client')).toBeTruthy()
  expect(screen.getByDisplayValue('OpenStreetMap')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Save changes' }).matches(':disabled')).toBe(true)
})

it.each([
  ['general', 'Default Basemap', 'osm', { default_basemap: 'osm' }],
  ['ingest', 'Blur Threshold', '90', { blur_threshold: 90 }],
  ['mission', 'Default Altitude (ft)', '160', { altitude_ft: 160 }],
  ['render', 'Flythrough FPS', '24', { flythrough_fps: 24 }],
] as const)('sends only the changed %s field', async (section, label, value, patch) => {
  window.history.replaceState({}, '', '/?section=' + section)
  const fetchMock = mockApi(() => jsonResponse(settingsFixture))
  renderWithQuery(<SettingsTab />)
  if (section === 'ingest') await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }))
  fireEvent.change(await screen.findByLabelText(label), { target: { value } })
  await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  const request = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')
  expect(JSON.parse(String(request?.[1]?.body))).toEqual({ [section]: patch })
})
