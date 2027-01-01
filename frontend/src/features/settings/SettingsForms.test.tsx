// level: component; area: platform-ops
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import GeneralSettings from './GeneralSettings'
import MissionPlanningSettings from './MissionPlanningSettings'
import ReconstructionSettings from './ReconstructionSettings'
import RenderExportSettings from './RenderExportSettings'
import IngestSettings from './IngestSettings'
import { useSettingsStore } from './settingsStore'
import SplatSettings from './SplatSettings'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { settingsFixture } from '../../test/settings'
import { useMapStore } from '../../shared/stores/mapStore'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it.each([
  { name: 'General', Component: GeneralSettings, current: 'EPSG:32617', invalid: 'invalid', error: 'Target CRS must look like EPSG:32617', advanced: false },
  { name: 'Mission', Component: MissionPlanningSettings, current: '0.7', invalid: '2', error: 'Side overlap must be less than 1', advanced: false },
  { name: 'Reconstruction', Component: ReconstructionSettings, current: '8', invalid: '0', error: 'COLMAP threads must be greater than 0', advanced: true },
  { name: 'Render', Component: RenderExportSettings, current: '30', invalid: '100', error: 'Flythrough FPS must be at most 60', advanced: false },
  { name: 'Splat', Component: SplatSettings, current: '1250', invalid: '0', error: 'Iterations must be greater than 0', advanced: false },
])('$name shows a validation error and blocks PATCH for invalid input', async ({ Component, current, invalid, error, advanced }) => {
  const fetchMock = mockApi(() => jsonResponse(settingsFixture))
  renderWithQuery(<Component settings={settingsFixture} />)
  if (advanced) await userEvent.click(screen.getByRole('button', { name: 'Advanced' }))
  const input = await screen.findByDisplayValue(current)
  await userEvent.clear(input)
  await userEvent.type(input, invalid)
  expect(screen.getByText(error)).toBeTruthy()
  const save = screen.getByRole('button', { name: 'Save changes' })
  expect((save as HTMLButtonElement).disabled).toBe(true)
  await userEvent.click(save)
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false)
})

it.each([
  { name: 'General', Component: GeneralSettings, advanced: false, controls: ['Theme', 'Default Landing Tab', 'Units', 'Coordinate Format', 'Decimal places', 'Default Basemap', 'Target CRS', 'Data Directory'] },
  { name: 'Mission', Component: MissionPlanningSettings, advanced: false, controls: ['Default Altitude (ft)', 'Flight Log Tolerance (s)'] },
  { name: 'Reconstruction', Component: ReconstructionSettings, advanced: true, controls: ['Default Preset', 'COLMAP Threads', 'SIFT Max Features', 'Feature Matcher', 'Camera Model'] },
  { name: 'Render', Component: RenderExportSettings, advanced: true, controls: ['Flythrough FPS', 'LOD Medium Ratio'] },
  { name: 'Splat', Component: SplatSettings, advanced: false, controls: ['Iterations'] },
])('$name names every control with its label', async ({ Component, advanced, controls }) => {
  mockApi(() => jsonResponse(settingsFixture))
  renderWithQuery(<Component settings={settingsFixture} />)
  if (advanced) await userEvent.click(screen.getByRole('button', { name: 'Advanced' }))
  for (const label of controls) expect((await screen.findAllByLabelText(label)).length).toBeGreaterThan(0)
})

it('ties a validation error and hint to the control', async () => {
  mockApi(() => jsonResponse(settingsFixture))
  renderWithQuery(<MissionPlanningSettings settings={settingsFixture} />)
  const input = await screen.findByLabelText('Side Overlap')
  await userEvent.clear(input)
  await userEvent.type(input, '2')
  expect(input.getAttribute('aria-invalid')).toBe('true')
  const described = input.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)!.textContent)
  expect(described).toEqual(['0-1 (e.g. 0.70 = 70%)', 'Side overlap must be less than 1'])
})

it.each([
  {
    name: 'General', Component: GeneralSettings, section: 'general', advanced: false,
    values: {
      'Default Basemap': 'osm', 'Target CRS': 'EPSG:32618', 'Imports Directory': './in',
      'Processed Directory': './out', 'Exports Directory': './share', 'Data Directory': './db',
    },
    keys: ['default_basemap', 'target_crs', 'imports_dir', 'processed_dir', 'exports_dir', 'data_dir'],
  },
  {
    name: 'Ingest', Component: IngestSettings, section: 'ingest', advanced: true,
    values: {
      'Thumbnail Size (px)': '300', 'Accepted Extensions': '.jpg, .tif', 'Thumbnail JPEG Quality': '80',
      'Blur Threshold': '90', 'Dark Threshold': '40', 'Bright Threshold': '220',
    },
    keys: ['thumbnail_size_px', 'accepted_extensions', 'thumbnail_jpeg_quality', 'blur_threshold', 'dark_threshold', 'bright_threshold'],
  },
  {
    name: 'Mission', Component: MissionPlanningSettings, section: 'mission', advanced: false,
    values: {
      'Default Altitude (ft)': '150', 'FOV Horizontal (°)': '80', 'FOV Vertical (°)': '50',
      'Image Width (px)': '4100', 'Image Height (px)': '3100', 'Side Overlap': '0.6', 'Forward Overlap': '0.7',
      'Lane Spacing (ft)': '90', 'Default Video FPS': '1.5', 'Battery Range (m)': '2500',
      'Mission Buffer': '0.2', 'Flight Log Tolerance (s)': '3',
    },
    keys: [
      'altitude_ft', 'fov_horizontal_deg', 'fov_vertical_deg', 'image_width_px', 'image_height_px',
      'desired_side_overlap', 'desired_forward_overlap', 'lane_spacing_ft', 'default_video_fps',
      'battery_range_m', 'mission_buffer_pct', 'flight_log_match_tolerance_sec',
    ],
  },
  {
    name: 'Reconstruction', Component: ReconstructionSettings, section: 'reconstruction', advanced: true,
    values: {
      'Default Preset': 'full', 'COLMAP Threads': '4', 'SIFT Max Features': '4096',
      'Feature Matcher': 'sequential', 'Camera Model': 'SIMPLE_PINHOLE',
    },
    keys: ['default_preset', 'colmap_threads', 'sift_max_features', 'matcher', 'camera_model'],
  },
  {
    name: 'Render', Component: RenderExportSettings, section: 'render', advanced: true,
    values: {
      'Flythrough FPS': '24', 'Flythrough Width (px)': '1280', 'Flythrough Height (px)': '720',
      'Thumbnail Size (px)': '256', 'Thumbnail Quality': '70', 'LOD Preview Ratio': '0.2', 'LOD Medium Ratio': '0.6',
    },
    keys: [
      'flythrough_fps', 'flythrough_width', 'flythrough_height', 'thumbnail_size_px', 'thumbnail_quality',
      'lod_preview_ratio', 'lod_medium_ratio',
    ],
  },
])('$name saves what each control was set to', async ({ Component, section, advanced, values, keys }) => {
  const fetchMock = mockApi(() => jsonResponse(settingsFixture))
  renderWithQuery(<Component settings={settingsFixture} />)
  if (advanced) await userEvent.click(screen.getByRole('button', { name: 'Advanced' }))
  for (const [label, value] of Object.entries(values)) {
    fireEvent.change(await screen.findByLabelText(label), { target: { value } })
  }
  await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  const body = JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')![1]!.body))
  const saved = keys.map((key) => String(body[section][key]))
  expect(saved).toEqual(Object.values(values).map((v) => (v === '.jpg, .tif' ? '.jpg,.tif' : v)))
})

it('saves the ingest checkbox, the display preferences and every splat field', async () => {
  const fetchMock = mockApi(() => jsonResponse(settingsFixture))
  renderWithQuery(<><GeneralSettings settings={settingsFixture} /><IngestSettings settings={settingsFixture} /><SplatSettings settings={settingsFixture} /></>)
  await userEvent.click(screen.getByLabelText('Units'))
  await userEvent.selectOptions(screen.getByLabelText('Units'), 'meters')
  await userEvent.selectOptions(screen.getByLabelText('Default Landing Tab'), 'jobs')
  fireEvent.change(screen.getByLabelText('Decimal places'), { target: { value: '4' } })
  await userEvent.selectOptions(screen.getByLabelText('Coordinate Format'), 'dms')
  await userEvent.click(screen.getByLabelText(/Enable reduced motion/))
  expect(useSettingsStore.getState()).toMatchObject({
    units: 'meters', defaultTab: 'jobs', coordPrecision: 4, coordFormat: 'dms', reducedMotion: true,
  })

  for (const toggle of screen.getAllByRole('button', { name: 'Advanced' })) await userEvent.click(toggle)
  await userEvent.click(screen.getByLabelText(/Enabled/))
  fireEvent.change(screen.getAllByLabelText('Iterations')[0]!, { target: { value: '2000' } })
  fireEvent.change(screen.getAllByLabelText('Max Gaussians')[0]!, { target: { value: '500000' } })
  fireEvent.change(screen.getAllByLabelText('SH Degree')[0]!, { target: { value: '2' } })
  fireEvent.change(screen.getAllByLabelText('Downscale Factor')[0]!, { target: { value: '8' } })
  for (const save of screen.getAllByRole('button', { name: 'Save changes' })) await userEvent.click(save)

  const bodies = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(String(init!.body)))
  expect(bodies[0].ingest.filter_zero_gps).toBe(!settingsFixture.ingest.filter_zero_gps)
  expect(bodies[1]).toEqual({
    reconstruction: { presets: { quick: { iterations: 2000, max_gaussians: 500000, sh_degree: 2, downscale_factor: 8 } } },
  })
})

it('changes the theme at once, without Save', async () => {
  mockApi(() => jsonResponse(settingsFixture))
  renderWithQuery(<GeneralSettings settings={settingsFixture} />)
  await userEvent.selectOptions(screen.getByLabelText('Theme'), 'Light')
  expect(document.documentElement.dataset.theme).toBe('light')
  await userEvent.selectOptions(screen.getByLabelText('Theme'), 'As computer')
  expect(useMapStore.getState().theme).toBe('system')
  // jsdom has no matchMedia, so the computer counts as not light.
  expect(document.documentElement.dataset.theme).toBe('dark')
})
